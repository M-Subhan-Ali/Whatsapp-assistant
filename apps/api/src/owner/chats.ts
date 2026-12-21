import type { Chat, ChatCursor, ChatFilter, ChatList, ChatMessage, SupportGrant } from "@app/db";
import { MAX_OWNER_REPLY_CHARS } from "@app/db";
import { html } from "hono/html";
import { ago, clock, customerLabel, handoffReasonLabel, shorten } from "./format.ts";

export const CHAT_FILTERS: { value: ChatFilter; label: string }[] = [
  { value: "waiting", label: "Waiting for a reply" },
  { value: "with_owner", label: "With you" },
  { value: "all", label: "All chats" },
];

export const isChatFilter = (v: unknown): v is ChatFilter =>
  CHAT_FILTERS.some((f) => f.value === v);

/** Messages shown after an action. Only these fixed texts can appear, never anything from the URL. */
export const CHAT_NOTICES = {
  taken: { kind: "ok", text: "You have taken over this chat. The assistant will stay quiet." },
  already: { kind: "ok", text: "You were already handling this chat." },
  sent: { kind: "ok", text: "Message sent." },
  returned: { kind: "ok", text: "Chat returned to the assistant." },
  not_found: { kind: "error", text: "That chat could not be found." },
  not_taken_over: {
    kind: "error",
    text: "Take over the chat first, so you and the assistant do not both reply.",
  },
  empty: { kind: "error", text: "Type a message first." },
  too_long: {
    kind: "error",
    text: `That message is too long. Please keep it under ${MAX_OWNER_REPLY_CHARS} characters.`,
  },
  window_closed: {
    kind: "error",
    text: "WhatsApp only allows a free message within 24 hours of the customer's last message.",
  },
  unavailable: { kind: "error", text: "Sending is not available right now. Please try again." },
  support_granted: {
    kind: "ok",
    text: "Support can now see this chat, and only this chat, for the time you chose. You can end it at any time, and every look is recorded under Settings.",
  },
  support_revoked: { kind: "ok", text: "Support can no longer see this chat." },
  support_failed: {
    kind: "error",
    text: "Support access could not be changed. Please check the choices and try again.",
  },
} as const;

export type ChatNoticeCode = keyof typeof CHAT_NOTICES;
export const isChatNotice = (v: unknown): v is ChatNoticeCode =>
  typeof v === "string" && Object.hasOwn(CHAT_NOTICES, v);

const CURSOR = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)_([0-9a-f-]{36})$/;
export const encodeChatCursor = (c: ChatCursor) => `${c.lastAt.toISOString()}_${c.id}`;

export function decodeChatCursor(value: string | undefined): ChatCursor | undefined {
  const m = value ? CURSOR.exec(value) : null;
  if (!m) return undefined;
  const lastAt = new Date(m[1]!);
  return Number.isNaN(lastAt.getTime()) ? undefined : { lastAt, id: m[2]! };
}

const noticeBanner = (code: ChatNoticeCode | undefined) => {
  if (!code) return "";
  const n = CHAT_NOTICES[code];
  return html`<p class="${n.kind === "ok" ? "notice" : "error"}" role="status">${n.text}</p>`;
};

// ---------------------------------------------------------------- the list

export type ChatsPage = {
  list: ChatList;
  counts: Record<ChatFilter, number>;
  filter: ChatFilter;
  now: Date;
};

export function chatsBody(p: ChatsPage) {
  const empty: Record<ChatFilter, string> = {
    waiting: "Every customer has been answered.",
    with_owner: "You are not handling any chats right now.",
    all: "No conversations yet.",
  };
  return html`<h1>Chats</h1>
    <nav class="tabs" aria-label="Chat filter">
      ${CHAT_FILTERS.map(
        (f) =>
          html`<a
            href="/owner/chats?filter=${f.value}"
            ${f.value === p.filter ? html`aria-current="page"` : ""}
            >${f.label} <span class="muted">(${p.counts[f.value]})</span></a
          >`,
      )}
    </nav>
    ${
      p.list.chats.length === 0
        ? html`<p class="card muted">${empty[p.filter]}</p>`
        : html`<div class="card">
            <ul class="rows">
              ${p.list.chats.map(
                (c) =>
                  html`<li>
                    <div>
                      <a class="strong" href="/owner/chats/${c.conversationId}"
                        >${customerLabel(c.customerName, c.customerWaId)}</a
                      >
                      ${c.state === "handed_off" ? html`<span class="badge">With you</span>` : ""}
                      ${c.waiting ? html`<span class="badge status-new">Waiting</span>` : ""}
                      <div class="preview">
                        ${
                          c.lastDirection === "outbound"
                            ? html`<span class="muted"
                                >${c.lastSentBy === "owner" ? "You" : "Assistant"}:
                              </span>`
                            : ""
                        }${c.lastMessage ? shorten(c.lastMessage, 140) : "(no text)"}
                      </div>
                    </div>
                    <div class="muted small nowrap">${ago(c.lastAt, p.now)}</div>
                  </li>`,
              )}
            </ul>
          </div>`
    }
    ${
      p.list.next
        ? html`<p>
            <a href="/owner/chats?filter=${p.filter}&before=${encodeChatCursor(p.list.next)}"
              >Older chats →</a
            >
          </p>`
        : ""
    }`;
}

// ---------------------------------------------------------------- one conversation

const SEND_ERRORS: Record<string, string> = {
  outside_24h_window: "Not sent: more than 24 hours since the customer last wrote",
  token_unreadable: "Not sent: the WhatsApp connection needs attention",
  retries_exhausted: "Not sent: WhatsApp could not be reached",
};

function describeError(error: string | null): string {
  if (!error) return "Not sent";
  return SEND_ERRORS[error] ?? `Not sent (${error})`;
}

function who(m: ChatMessage): string {
  if (m.direction === "inbound") return "Customer";
  if (m.type === "notice") return "Automatic notice";
  return m.sentBy === "owner" ? "You" : "Assistant";
}

function content(m: ChatMessage) {
  if (m.type === "audio") {
    return m.transcript
      ? html`<span class="muted">Voice note:</span> “${m.transcript}”`
      : html`<span class="muted">Voice note (not transcribed)</span>`;
  }
  if (m.body) return html`<span class="text">${m.body}</span>`;
  return html`<span class="muted">(${m.type} message)</span>`;
}

function bubble(m: ChatMessage, timeZone: string) {
  const mine = m.direction === "outbound";
  const failed = mine && m.status === "failed";
  return html`<div class="msg ${mine ? "out" : "in"} ${m.type === "notice" ? "note" : ""}">
    <div class="msg-meta">
      <strong>${who(m)}</strong> <span class="muted">${clock(m.createdAt, timeZone)}</span>
      ${
        mine && !failed && m.status !== "sent"
          ? html`<span class="muted small">· ${m.status}</span>`
          : ""
      }
    </div>
    <div>${content(m)}</div>
    ${failed ? html`<div class="send-failed">${describeError(m.error)}</div>` : ""}
  </div>`;
}

const dayOf = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(d);

export type ChatPage = {
  chat: Chat;
  now: Date;
  timeZone: string;
  /** Can the owner send a free message right now (inside WhatsApp's 24-hour window)? */
  canReply: boolean;
  notice?: ChatNoticeCode;
  /**
   * Letting platform support see this one chat. Only owners can; `active` is support's current
   * access, if any. Leave out to show nothing (staff).
   */
  support?: { active: SupportGrant | null };
};

/** "until 14:30 on 22 Dec", on the business's own clock. */
function until(date: Date, timeZone: string): string {
  const day = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" }).format(
    date,
  );
  return `${clock(date, timeZone)} on ${day}`;
}

function supportSection(chat: Chat, p: ChatPage, support: NonNullable<ChatPage["support"]>) {
  const base = `/owner/chats/${chat.conversationId}/support`;
  return html`<section class="card" id="support">
    <h2>Help from support</h2>
    ${
      support.active
        ? html`<p>
              <strong>Support can see this chat</strong> until
              ${until(support.active.expiresAt, p.timeZone)}.
              <span class="muted small">Allowed by ${support.active.grantedByEmail}.</span>
            </p>
            ${support.active.reason ? html`<p class="muted">Reason: ${shorten(support.active.reason, 300)}</p>` : ""}
            <form class="inline" method="post" action="${base}/${support.active.id}/revoke">
              <button type="submit" class="secondary">End support's access now</button>
            </form>`
        : html`<p class="muted">
              Nobody on the platform team can read your chats. If something looks wrong in this chat
              and you want help, you can let support see this one chat for a limited time. They
              cannot see any other chat, and every look is recorded for you under Settings.
            </p>
            <form method="post" action="${base}/grant">
              <label for="support-reason">What do you want help with? (optional)</label>
              <textarea id="support-reason" name="reason" rows="2" maxlength="300"></textarea>
              <label for="support-hours">For how long</label>
              <select id="support-hours" name="hours">
                <option value="1">1 hour</option>
                <option value="24" selected>1 day</option>
                <option value="72">3 days</option>
              </select>
              <p><button type="submit" class="secondary">Let support see this chat</button></p>
            </form>`
    }
  </section>`;
}

export function chatBody(p: ChatPage) {
  const { chat } = p;
  const withOwner = chat.state === "handed_off";
  const action = (name: string, label: string, css = "") =>
    html`<form class="inline" method="post" action="/owner/chats/${chat.conversationId}/${name}">
      <button type="submit" class="${css}">${label}</button>
    </form>`;

  let lastDay = "";
  const items = chat.messages.map((m) => {
    const day = dayOf(m.createdAt, p.timeZone);
    const heading = day === lastDay ? "" : html`<div class="day">${day}</div>`;
    lastDay = day;
    return html`${heading}${bubble(m, p.timeZone)}`;
  });

  return html`<p class="small"><a href="/owner/chats">← All chats</a></p>
    <h1>
      ${customerLabel(chat.customerName, chat.customerWaId)}
      ${withOwner ? html`<span class="badge">With you</span>` : ""}
    </h1>
    <p class="muted">+${chat.customerWaId}</p>
    ${noticeBanner(p.notice)}
    ${
      chat.openHandoff
        ? html`<div class="card flag">
            <strong>${handoffReasonLabel(chat.openHandoff.reason)}</strong>
            <span class="muted"> · ${ago(chat.openHandoff.createdAt, p.now)}</span>
            ${chat.openHandoff.note ? html`<div>${shorten(chat.openHandoff.note, 300)}</div>` : ""}
          </div>`
        : ""
    }

    <section class="card">
      ${chat.truncated ? html`<p class="muted small">Showing the latest messages only.</p>` : ""}
      <div class="thread">${items}</div>
      <a id="latest"></a>
    </section>

    <section class="card">
      ${
        withOwner
          ? html`${
                p.canReply
                  ? html`<form method="post" action="/owner/chats/${chat.conversationId}/reply">
                      <label for="text">Your reply</label>
                      <textarea
                        id="text"
                        name="text"
                        rows="3"
                        maxlength="${MAX_OWNER_REPLY_CHARS}"
                        required
                      ></textarea>
                      <p><button type="submit">Send</button></p>
                    </form>`
                  : html`<p class="error">
                      It has been more than 24 hours since this customer last wrote. WhatsApp does
                      not allow a free message now, only an approved template.
                    </p>`
              }
              <p class="muted small">
                The assistant stays quiet while you handle this chat. When you are done:
              </p>
              ${action("return", "Return to the assistant", "secondary")}`
          : html`<p class="muted">
                The assistant is answering this customer. Take over if you want to reply yourself:
                the assistant stops until you return the chat.
              </p>
              ${action("take-over", "Take over this chat")}`
      }
    </section>
    ${p.support ? supportSection(chat, p, p.support) : ""}`;
}
