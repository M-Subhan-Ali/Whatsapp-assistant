import type { HandoffCursor, HandoffList, HandoffRow, HandoffStatus } from "@app/db";
import { html } from "hono/html";
import { ago, customerLabel, duration, handoffReasonLabel, shorten } from "./format.ts";

export const HANDOFF_TABS: { value: HandoffStatus; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
];

export const isHandoffStatus = (v: unknown): v is HandoffStatus =>
  HANDOFF_TABS.some((t) => t.value === v);

/** Messages shown after an action. Only these fixed texts can appear, never anything from the URL. */
export const HANDOFF_NOTICES = {
  returned: {
    kind: "ok",
    text: "Marked as handled. The assistant is answering this customer again.",
  },
  kept: {
    kind: "ok",
    text: "Marked as handled. The chat stays with you, so the assistant remains quiet there.",
  },
  already_resolved: {
    kind: "error",
    text: "Someone already closed that one. The list is up to date.",
  },
  not_found: { kind: "error", text: "That handoff could not be found." },
} as const;

export type HandoffNoticeCode = keyof typeof HANDOFF_NOTICES;
export const isHandoffNotice = (v: unknown): v is HandoffNoticeCode =>
  typeof v === "string" && Object.hasOwn(HANDOFF_NOTICES, v);

const CURSOR = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)_([0-9a-f-]{36})$/;
export const encodeHandoffCursor = (c: HandoffCursor) => `${c.resolvedAt.toISOString()}_${c.id}`;

export function decodeHandoffCursor(value: string | undefined): HandoffCursor | undefined {
  const m = value ? CURSOR.exec(value) : null;
  if (!m) return undefined;
  const resolvedAt = new Date(m[1]!);
  return Number.isNaN(resolvedAt.getTime()) ? undefined : { resolvedAt, id: m[2]! };
}

function actions(h: HandoffRow) {
  const form = (how: "return" | "keep", label: string, css = "") =>
    html`<form class="inline" method="post" action="/owner/handoffs/${h.id}/resolve">
      <input type="hidden" name="how" value="${how}" />
      <button type="submit" class="${css}">${label}</button>
    </form>`;

  return html`<div class="actions">
    <a class="button-link" href="/owner/chats/${h.conversationId}">Open chat</a>
    ${form("return", "Handled · assistant takes over again")}
    ${form("keep", "Handled · I will keep the chat", "secondary")}
  </div>`;
}

function card(h: HandoffRow, now: Date) {
  const open = h.status === "open";
  return html`<article class="card">
    <div class="order-head">
      <div>
        <a class="strong" href="/owner/chats/${h.conversationId}"
          >${customerLabel(h.customerName, h.customerWaId)}</a
        >
        <span class="badge">${handoffReasonLabel(h.reason)}</span>
        <div class="muted small">
          ${
            open
              ? html`Waiting ${ago(h.createdAt, now).replace(" ago", "")}`
              : html`Resolved
                ${h.resolvedAt ? ago(h.resolvedAt, now) : ""}${
                  h.resolvedAt
                    ? html`, after ${duration(h.resolvedAt.getTime() - h.createdAt.getTime())}`
                    : ""
                }`
          }
        </div>
      </div>
    </div>
    ${h.note ? html`<p>${shorten(h.note, 300)}</p>` : ""}
    ${
      h.lastMessage
        ? html`<p class="muted">Customer's last message: “${shorten(h.lastMessage, 160)}”</p>`
        : ""
    }
    ${
      open
        ? actions(h)
        : h.chatState === "handed_off"
          ? html`<p class="muted small">
              This chat is still with you, so the assistant stays quiet there.
              <a href="/owner/chats/${h.conversationId}">Open it</a> to reply or return it.
            </p>`
          : ""
    }
  </article>`;
}

export type HandoffsPage = {
  list: HandoffList;
  counts: Record<HandoffStatus, number>;
  status: HandoffStatus;
  now: Date;
  notice?: HandoffNoticeCode;
};

export function handoffsBody(p: HandoffsPage) {
  const notice = p.notice ? HANDOFF_NOTICES[p.notice] : null;
  return html`<h1>Handoffs</h1>
    <p class="muted">
      Chats the assistant passed to a person: complaints, refunds, requests for a person, and
      anything it could not handle safely.
    </p>
    ${
      notice
        ? html`<p class="${notice.kind === "ok" ? "notice" : "error"}" role="status">
            ${notice.text}
          </p>`
        : ""
    }
    <nav class="tabs" aria-label="Handoff status">
      ${HANDOFF_TABS.map(
        (t) =>
          html`<a
            href="/owner/handoffs?status=${t.value}"
            ${t.value === p.status ? html`aria-current="page"` : ""}
            >${t.label} <span class="muted">(${p.counts[t.value]})</span></a
          >`,
      )}
    </nav>
    ${
      p.list.handoffs.length === 0
        ? html`<p class="card muted">
            ${p.status === "open" ? "Nobody is waiting for you." : "Nothing has been resolved yet."}
          </p>`
        : p.list.handoffs.map((h) => card(h, p.now))
    }
    ${
      p.list.next
        ? html`<p>
            <a href="/owner/handoffs?status=resolved&before=${encodeHandoffCursor(p.list.next)}"
              >Older handoffs →</a
            >
          </p>`
        : ""
    }`;
}
