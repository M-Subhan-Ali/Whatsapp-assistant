import { formatMoney } from "@app/core";
import type { ReplyTimes, ResultRange, ResultsSummary } from "@app/db";
import { html } from "hono/html";
import { handoffReasonLabel } from "./format.ts";

export const RANGE_TABS: { days: ResultRange; value: string; label: string; period: string }[] = [
  { days: 1, value: "today", label: "Today", period: "today" },
  { days: 7, value: "7", label: "Last 7 days", period: "in the last 7 days" },
  { days: 30, value: "30", label: "Last 30 days", period: "in the last 30 days" },
];

/** The range asked for in the address, or the last 7 days when it is missing or not one we offer. */
export function parseRange(value: string | undefined): ResultRange {
  return RANGE_TABS.find((t) => t.value === value)?.days ?? 7;
}

/** "42%", or a dash when there is nothing to divide by. */
export function percent(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "–";
}

/** A reply time in plain words: "8 s", "2 min 10 s", "1 h 5 min". A dash when there were none. */
export function replyTime(seconds: number | null): string {
  if (seconds === null) return "–";
  const total = Math.max(Math.round(seconds), 0);
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) {
    const rest = total % 60;
    return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

const tile = (label: string, value: string, hint = "") =>
  html`<div class="tile">
    <div class="tile-value">${value}</div>
    <div class="tile-label">${label}</div>
    ${hint ? html`<div class="muted small">${hint}</div>` : ""}
  </div>`;

const replyRow = (who: string, r: ReplyTimes) =>
  html`<tr>
    <td>${who}</td>
    <td><strong>${replyTime(r.medianSeconds)}</strong></td>
    <td class="muted">${r.count} ${r.count === 1 ? "reply" : "replies"}</td>
  </tr>`;

/** The Results screen: how the assistant is doing, over today, the last 7 days or the last 30. */
export function resultsBody(r: ResultsSummary, ctx: { currency: string }) {
  const tab = RANGE_TABS.find((t) => t.days === r.days)!;
  const alone = r.chats - r.handedOffChats;

  return html`<h1>Results</h1>
    <nav class="tabs" aria-label="Period">
      ${RANGE_TABS.map(
        (t) =>
          html`<a
            href="/owner/results?range=${t.value}"
            ${t.days === r.days ? html`aria-current="page"` : ""}
            >${t.label}</a
          >`,
      )}
    </nav>
    ${
      r.chats === 0 && r.orders === 0
        ? html`<p class="card muted">No chats or orders ${tab.period} yet.</p>`
        : html`
            <div class="tiles">
              ${tile("Chats", String(r.chats), "customers who wrote to you")}
              ${tile(
                "Handled by the assistant",
                percent(alone, r.chats),
                `${alone} of ${r.chats} chats, no person needed`,
              )}
              ${tile(
                "Handoff rate",
                percent(r.handedOffChats, r.chats),
                `${r.handedOffChats} ${r.handedOffChats === 1 ? "chat" : "chats"} went to a person`,
              )}
              ${tile(
                "Orders captured",
                String(r.orders),
                r.orders > 0 ? formatMoney(r.salesMinor, ctx.currency) : "no sales yet",
              )}
              ${tile(
                "Chats that became an order",
                percent(r.chatsWithOrder, r.chats),
                `${r.chatsWithOrder} of ${r.chats} chats`,
              )}
            </div>

            <section class="card">
              <h2>How fast customers get an answer</h2>
              <p class="muted small">
                The middle wait, from a customer's message to the first reply. Half of the replies
                were faster than this. Messages sent in a row count once.
              </p>
              <table>
                <tbody>
                  ${replyRow("Assistant", r.assistantReply)}
                  ${replyRow("You or your staff", r.personReply)}
                </tbody>
              </table>
            </section>

            <section class="card">
              <h2>Why chats went to a person</h2>
              ${
                r.handoffReasons.length === 0
                  ? html`<p class="muted">No chats were handed over ${tab.period}.</p>`
                  : html`<ul>
                      ${r.handoffReasons.map(
                        (h) =>
                          html`<li>
                            ${handoffReasonLabel(h.reason)}: <strong>${h.count}</strong>
                          </li>`,
                      )}
                    </ul>`
              }
            </section>
          `
    }`;
}
