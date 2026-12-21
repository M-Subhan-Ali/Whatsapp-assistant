import type { AdminAuditEntry, AdminSupportGrant, SupportChat } from "@app/db";
import { html } from "hono/html";

/**
 * The admin's side of support access. Support can see which businesses have allowed access to a
 * chat, and open one that is currently allowed. Opening is a button press (a POST), never a plain
 * link, so a browser pre-loading pages cannot read a chat, and every opening is recorded by the
 * database function that returns the messages.
 */

const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

export const ACTION_LABEL: Record<string, string> = {
  support_grant_created: "Owner allowed support to see a chat",
  support_grant_revoked: "Owner ended support's access",
  support_chat_viewed: "Support opened a chat",
  support_view_denied: "Support was refused (no active access)",
  admin_login: "Admin logged in",
};

export const describeAction = (action: string) => ACTION_LABEL[action] ?? action;

export type SupportPage = {
  grants: AdminSupportGrant[];
  trail: AdminAuditEntry[];
  /** Shown after an attempt to open a chat that was not available. */
  notice?: string;
};

export function supportBody(p: SupportPage) {
  const open = p.grants.filter((g) => g.active);
  return html`<h1>Support access</h1>
    <p class="muted">
      Support cannot read any chat unless the business's owner allowed it, for that one chat and for
      a limited time. Opening a chat is recorded with your email, and the business can see the
      record.
    </p>
    ${p.notice ? html`<p class="error" role="alert">${p.notice}</p>` : ""}

    <h2>Chats you can open</h2>
    ${
      open.length === 0
        ? html`<p class="card muted">No business has allowed access right now.</p>`
        : html`<div class="card scroll">
            <table class="data">
              <thead>
                <tr>
                  <th>Business</th>
                  <th>What they want help with</th>
                  <th>Allowed by</th>
                  <th>Access ends</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                ${open.map(
                  (g) =>
                    html`<tr>
                      <td><strong>${g.businessName}</strong></td>
                      <td>${g.reason ?? html`<span class="muted">No reason given</span>`}</td>
                      <td>${g.grantedByEmail}</td>
                      <td class="nowrap">${utc(g.expiresAt)}</td>
                      <td>
                        <form method="post" action="/admin/support/${g.id}/open">
                          <button type="submit">Open chat</button>
                        </form>
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>`
    }

    <h2>Recent activity</h2>
    ${
      p.trail.length === 0
        ? html`<p class="card muted">Nothing recorded yet.</p>`
        : html`<div class="card scroll">
            <table class="data">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Who</th>
                  <th>Business</th>
                  <th>What</th>
                </tr>
              </thead>
              <tbody>
                ${p.trail.map(
                  (e) =>
                    html`<tr>
                      <td class="nowrap">${utc(e.at)}</td>
                      <td>${e.actorLabel}</td>
                      <td>${e.businessName ?? html`<span class="muted">none</span>`}</td>
                      <td>${describeAction(e.action)}</td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>`
    }`;
}

/** One chat opened for support: the messages in order, with the customer's number hidden. */
export function supportChatBody(chat: SupportChat) {
  return html`<p class="small"><a href="/admin/support">← Support access</a></p>
    <h1>A chat at ${chat.business}</h1>
    <p class="muted">
      Customer ${chat.customerHint}. Access ends ${utc(chat.expiresAt)}.
      ${chat.reason ? html`They asked for help with: ${chat.reason}` : ""}
    </p>
    <p class="notice" role="status">
      This look has been recorded, and the business can see it. Do not copy what is in this chat
      anywhere else.
    </p>
    <section class="card">
      ${
        chat.messages.length === 0
          ? html`<p class="muted">There are no messages in this chat.</p>`
          : html`<div class="thread">
              ${chat.messages.map((m) => {
                const mine = m.direction === "outbound";
                const who = !mine
                  ? "Customer"
                  : m.sentBy === "owner"
                    ? "Owner"
                    : m.type === "notice"
                      ? "Automatic notice"
                      : "Assistant";
                return html`<div class="msg ${mine ? "out" : "in"}">
                  <div class="msg-meta muted">${who} · ${utc(m.at)}</div>
                  <div class="text">${m.text || html`<span class="muted">(${m.type})</span>`}</div>
                </div>`;
              })}
            </div>`
      }
    </section>`;
}
