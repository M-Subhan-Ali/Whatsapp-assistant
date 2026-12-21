import { COST_WARNING_FRACTION } from "@app/db";
import type { AdminClient, ClientHealthRow, MonthlyUsageRow } from "@app/db";
import { html } from "hono/html";
import { ago } from "../owner/format.ts";

/** US dollars from millionths of a dollar: "$0.0153" for small sums, "$12.40" from a dollar up. */
export function usd(micros: number): string {
  const dollars = micros / 1_000_000;
  // Four decimals below a dollar, two from a dollar up. Chosen after rounding, so a hair under
  // a dollar reads "$1.00" and not "$1.0000".
  return dollars >= 0.99995 ? `$${dollars.toFixed(2)}` : `$${dollars.toFixed(4)}`;
}

const number = (n: number) => n.toLocaleString("en-US");

const statusBadge = (status: "active" | "paused") =>
  html`<span class="badge status-${status}">${status === "active" ? "Active" : "Paused"}</span>`;

// ---------------------------------------------------------------- clients

/** The Clients screen: every business and whether it is set up. */
export function clientsBody(clients: AdminClient[]) {
  return html`<h1>Clients</h1>
    ${
      clients.length === 0
        ? html`<p class="card muted">No businesses yet.</p>`
        : html`<div class="card scroll">
              <table class="data">
                <thead>
                  <tr>
                    <th>Business</th>
                    <th>Type</th>
                    <th>Status</th>
                    <th class="num">WhatsApp numbers</th>
                    <th>Own token stored</th>
                    <th class="num">Staff logins</th>
                    <th class="num">Daily AI limit</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  ${clients.map(
                    (c) =>
                      html`<tr>
                        <td>
                          <strong>${c.name}</strong>
                          <div class="muted small">${c.slug} · ${c.timezone}</div>
                        </td>
                        <td>${c.businessType}</td>
                        <td>${statusBadge(c.status)}</td>
                        <td class="num">${c.phoneNumbers}</td>
                        <td>
                          ${
                            c.phoneNumbers === 0
                              ? html`<span class="attn">No number</span>`
                              : c.allNumbersHaveToken
                                ? html`<span class="good">Yes</span>`
                                : html`<span class="muted">Uses default token</span>`
                          }
                        </td>
                        <td class="num">${c.staffLogins}</td>
                        <td class="num">
                          ${
                            c.dailyCostCeilingMinor == null
                              ? html`<span class="muted">none</span>`
                              : // Stored in US cents, whatever the business's own currency is.
                                usd(c.dailyCostCeilingMinor * 10_000)
                          }
                        </td>
                        <td>${c.createdAt.toISOString().slice(0, 10)}</td>
                      </tr>`,
                  )}
                </tbody>
              </table>
            </div>
            <p class="muted small">
              ${clients.length} business${clients.length === 1 ? "" : "es"}. This screen shows how
              each is set up, never its customers, orders or messages.
            </p>`
    }`;
}

// ---------------------------------------------------------------- usage

const monthLabel = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  }).format(new Date(Date.UTC(y, m - 1, 1)));
};

export type UsagePage = {
  /** "YYYY-MM" */
  month: string;
  previous: string;
  next: string;
  current: string;
  rows: MonthlyUsageRow[];
};

/** The Usage and cost screen: what each business used in a month and what it cost. */
export function usageBody(p: UsagePage) {
  const total = p.rows.reduce(
    (t, r) => ({
      aiCost: t.aiCost + r.aiCostMicros,
      waCost: t.waCost + r.waCostMicros,
      waMessages: t.waMessages + r.waBillableMessages,
      unpriced: t.unpriced + r.waMessagesUnpriced,
      tokensIn: t.tokensIn + r.llmInputTokens,
      tokensOut: t.tokensOut + r.llmOutputTokens,
      speech: t.speech + r.speechSeconds,
      calls: t.calls + r.callMinutes,
    }),
    {
      aiCost: 0,
      waCost: 0,
      waMessages: 0,
      unpriced: 0,
      tokensIn: 0,
      tokensOut: 0,
      speech: 0,
      calls: 0,
    },
  );
  const link = (m: string) => `/admin/usage?month=${m}`;

  return html`<h1>Usage and cost</h1>
    <nav class="tabs" aria-label="Month">
      <a href="${link(p.previous)}">← ${monthLabel(p.previous)}</a>
      <a href="${link(p.current)}" ${p.month === p.current ? html`aria-current="page"` : ""}
        >This month</a
      >
      <a href="${link(p.next)}">${monthLabel(p.next)} →</a>
    </nav>
    <p class="muted">${monthLabel(p.month)} (UTC calendar month). Costs are in US dollars.</p>
    ${
      p.rows.length === 0
        ? html`<p class="card muted">No businesses yet.</p>`
        : html`<div class="card scroll">
              <table class="data">
                <thead>
                  <tr>
                    <th>Business</th>
                    <th class="num">AI tokens in / out</th>
                    <th class="num">Speech (min)</th>
                    <th class="num">Calls (min)</th>
                    <th class="num">Billable WhatsApp messages</th>
                    <th class="num">AI cost</th>
                    <th class="num">WhatsApp cost</th>
                  </tr>
                </thead>
                <tbody>
                  ${p.rows.map(
                    (r) =>
                      html`<tr>
                        <td>
                          <strong>${r.name}</strong>
                          <div class="muted small">${r.slug}</div>
                        </td>
                        <td class="num">
                          ${number(r.llmInputTokens)} / ${number(r.llmOutputTokens)}
                        </td>
                        <td class="num">${(r.speechSeconds / 60).toFixed(1)}</td>
                        <td class="num">${number(r.callMinutes)}</td>
                        <td class="num">
                          ${number(r.waBillableMessages)}
                          ${
                            r.waMessagesUnpriced > 0
                              ? html`<div class="muted small">
                                  ${r.waMessagesUnpriced} with no price
                                </div>`
                              : ""
                          }
                        </td>
                        <td class="num">${usd(r.aiCostMicros)}</td>
                        <td class="num">${usd(r.waCostMicros)}</td>
                      </tr>`,
                  )}
                </tbody>
                <tfoot>
                  <tr>
                    <td>All businesses</td>
                    <td class="num">${number(total.tokensIn)} / ${number(total.tokensOut)}</td>
                    <td class="num">${(total.speech / 60).toFixed(1)}</td>
                    <td class="num">${number(total.calls)}</td>
                    <td class="num">${number(total.waMessages)}</td>
                    <td class="num">${usd(total.aiCost)}</td>
                    <td class="num">${usd(total.waCost)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            ${
              total.unpriced > 0
                ? html`<p class="card">
                    <strong
                      >${total.unpriced} billable WhatsApp message${total.unpriced === 1 ? "" : "s"}
                      ${total.unpriced === 1 ? "has" : "have"} no price yet.</strong
                    >
                    Their cost is not in the WhatsApp total. Set the rates from Meta's current rate
                    card (WHATSAPP_RATES_USD) and later messages will be priced; earlier ones keep
                    an unknown price.
                  </p>`
                : ""
            }`
    }`;
}

// ---------------------------------------------------------------- health

const STALE_AFTER_DAYS = 7;

/** What, if anything, needs attention for one business. Empty means it looks fine. */
export function healthFlags(row: ClientHealthRow, now: Date): string[] {
  const flags: string[] = [];
  if (row.status === "paused") flags.push("Paused");
  if (row.dailyCeilingMicros !== null && row.dailyCeilingMicros > 0) {
    const used = row.aiSpendTodayMicros / row.dailyCeilingMicros;
    if (used >= 1) flags.push("Daily AI limit reached: replies are paused until midnight");
    else if (used >= COST_WARNING_FRACTION) {
      flags.push(`Used ${Math.floor(used * 100)}% of its daily AI limit`);
    }
  }
  if (row.openAlerts > 0)
    flags.push(`${row.openAlerts} open alert${row.openAlerts === 1 ? "" : "s"}`);
  if (row.failedMessages24h > 0) {
    flags.push(
      `${row.failedMessages24h} message${row.failedMessages24h === 1 ? "" : "s"} failed to send`,
    );
  }
  if (row.failedOwnerAlerts24h > 0) {
    flags.push(
      `${row.failedOwnerAlerts24h} owner alert${row.failedOwnerAlerts24h === 1 ? "" : "s"} failed`,
    );
  }
  if (row.status === "active" && row.lastInboundAt === null) flags.push("No customer message yet");
  else if (
    row.status === "active" &&
    row.lastInboundAt &&
    now.getTime() - row.lastInboundAt.getTime() > STALE_AFTER_DAYS * 86_400_000
  ) {
    flags.push(`Quiet for over ${STALE_AFTER_DAYS} days`);
  }
  return flags;
}

/** The Health screen: is each business working, with nothing from its chats. */
export function healthBody(rows: ClientHealthRow[], now: Date) {
  const flagged = rows.filter((r) => healthFlags(r, now).length > 0).length;
  return html`<h1>Health</h1>
    <p class="${flagged > 0 ? "attn" : "good"}">
      ${
        flagged === 0
          ? "Everything looks fine."
          : `${flagged} business${flagged === 1 ? "" : "es"} need${flagged === 1 ? "s" : ""} attention.`
      }
    </p>
    ${
      rows.length === 0
        ? html`<p class="card muted">No businesses yet.</p>`
        : html`<div class="card scroll">
              <table class="data">
                <thead>
                  <tr>
                    <th>Business</th>
                    <th>Needs attention</th>
                    <th>Last customer message</th>
                    <th class="num">Messages in / out (24 h)</th>
                    <th class="num">AI spend today / daily limit</th>
                  </tr>
                </thead>
                <tbody>
                  ${rows.map((r) => {
                    const flags = healthFlags(r, now);
                    return html`<tr>
                      <td>
                        <strong>${r.name}</strong> ${statusBadge(r.status)}
                        <div class="muted small">${r.slug}</div>
                      </td>
                      <td>
                        ${
                          flags.length === 0
                            ? html`<span class="good">OK</span>`
                            : html`<ul class="attn">
                                ${flags.map((f) => html`<li>${f}</li>`)}
                              </ul>`
                        }
                      </td>
                      <td>
                        ${r.lastInboundAt ? ago(r.lastInboundAt, now) : html`<span class="muted">never</span>`}
                      </td>
                      <td class="num">${r.inbound24h} / ${r.outbound24h}</td>
                      <td class="num">
                        ${usd(r.aiSpendTodayMicros)} /
                        ${
                          r.dailyCeilingMicros === null
                            ? html`<span class="muted">no limit</span>`
                            : usd(r.dailyCeilingMicros)
                        }
                      </td>
                    </tr>`;
                  })}
                </tbody>
              </table>
            </div>
            <p class="muted small">
              Counts and times only. An admin cannot read any business's messages, customers or
              orders.
            </p>`
    }`;
}
