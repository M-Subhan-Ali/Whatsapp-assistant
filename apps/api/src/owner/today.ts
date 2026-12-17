import { formatMoney } from "@app/core";
import type { TodaySummary } from "@app/db";
import { html } from "hono/html";
import { ago, clock, customerLabel, handoffReasonLabel, shorten } from "./format.ts";

type Context = { now: Date; timeZone: string; currency: string };

const tile = (label: string, value: string, hint = "") =>
  html`<div class="tile">
    <div class="tile-value">${value}</div>
    <div class="tile-label">${label}</div>
    ${hint ? html`<div class="muted small">${hint}</div>` : ""}
  </div>`;

const empty = (text: string) => html`<p class="muted">${text}</p>`;

/** The Today screen: what needs the owner's attention right now. */
export function todayBody(s: TodaySummary, ctx: Context) {
  const { now } = ctx;
  const more = (shown: number, total: number) =>
    total > shown ? html`<p class="muted small">…and ${total - shown} more</p>` : "";

  return html`<h1>Today</h1>

    <div class="tiles">
      ${tile("New orders", String(s.newOrderCount), "waiting to be handled")}
      ${tile(
        "Sales today",
        formatMoney(s.salesTodayMinor, ctx.currency),
        `${s.ordersToday} order${s.ordersToday === 1 ? "" : "s"}`,
      )}
      ${tile("Needs a person", String(s.openHandoffCount), "open handoffs")}
      ${tile("Chats waiting", String(s.waitingChatCount), "no reply yet")}
      ${tile("Bookings today", String(s.bookingsToday.length))}
    </div>

    <section class="card">
      <h2>New orders</h2>
      ${
        s.newOrders.length === 0
          ? empty("No new orders waiting.")
          : html`<ul class="rows">
              ${s.newOrders.map(
                (o) =>
                  html`<li>
                    <div>
                      <strong>${customerLabel(o.customerName, o.customerWaId)}</strong>
                      <span class="muted"> · ${ago(o.createdAt, now)}</span>
                      <div>${o.items || "(no items)"}</div>
                    </div>
                    <div class="amount">${formatMoney(o.totalMinor, o.currency)}</div>
                  </li>`,
              )}
            </ul>`
      }
      ${more(s.newOrders.length, s.newOrderCount)}
      <p class="small"><a href="/owner/orders">Open the Orders screen →</a></p>
    </section>

    <section class="card">
      <h2>Needs a person</h2>
      ${
        s.openHandoffs.length === 0
          ? empty("Nobody is waiting for you.")
          : html`<ul class="rows">
              ${s.openHandoffs.map(
                (h) =>
                  html`<li>
                    <div>
                      <a class="strong" href="/owner/chats/${h.conversationId}"
                        >${customerLabel(h.customerName, h.customerWaId)}</a
                      >
                      <span class="badge">${handoffReasonLabel(h.reason)}</span>
                      <span class="muted"> · ${ago(h.createdAt, now)}</span>
                      ${h.note ? html`<div>${shorten(h.note)}</div>` : ""}
                    </div>
                  </li>`,
              )}
            </ul>`
      }
      ${more(s.openHandoffs.length, s.openHandoffCount)}
      <p class="small"><a href="/owner/handoffs">Open the Handoffs screen →</a></p>
    </section>

    <section class="card">
      <h2>Chats waiting for a reply</h2>
      ${
        s.waitingChats.length === 0
          ? empty("Every customer has been answered.")
          : html`<ul class="rows">
              ${s.waitingChats.map(
                (w) =>
                  html`<li>
                    <div>
                      <a class="strong" href="/owner/chats/${w.conversationId}"
                        >${customerLabel(w.customerName, w.customerWaId)}</a
                      >
                      <span class="muted">
                        · waiting ${ago(w.waitingSince, now).replace(" ago", "")}</span
                      >
                      ${w.lastMessage ? html`<div>${shorten(w.lastMessage)}</div>` : ""}
                    </div>
                  </li>`,
              )}
            </ul>`
      }
      ${more(s.waitingChats.length, s.waitingChatCount)}
    </section>

    <section class="card">
      <h2>Bookings today</h2>
      ${
        s.bookingsToday.length === 0
          ? empty("No bookings today.")
          : html`<ul class="rows">
              ${s.bookingsToday.map(
                (b) =>
                  html`<li>
                    <div>
                      <strong
                        >${clock(b.startsAt, ctx.timeZone)}–${clock(b.endsAt, ctx.timeZone)}</strong
                      >
                      ${customerLabel(b.customerName, b.customerWaId)}
                      <span class="badge">${b.status}</span>
                      ${b.notes ? html`<div>${shorten(b.notes)}</div>` : ""}
                    </div>
                  </li>`,
              )}
            </ul>`
      }
    </section>`;
}
