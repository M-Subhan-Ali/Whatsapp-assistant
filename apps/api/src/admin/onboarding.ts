import type { ClientSetupRow } from "@app/db";
import { html } from "hono/html";

/**
 * The onboarding checklist for a new business: everything that can be checked from the platform's
 * own data. The steps that cannot (the agreement, Meta's approvals, training the owner) are in
 * docs/onboarding-checklist.md. The answers come from the client_setup view, so this page knows
 * whether a menu exists but never what is on it.
 */

export type ChecklistItem = {
  key: string;
  label: string;
  done: boolean;
  /** Needed before going live. Recommended items do not hold a business back. */
  required: boolean;
  /** What to do when it is not done. */
  hint: string;
};

export function setupChecklist(r: ClientSetupRow): ChecklistItem[] {
  return [
    {
      key: "number",
      label: "WhatsApp number connected",
      done: r.phoneNumbers > 0,
      required: true,
      hint:
        r.numbersUnfinished > 0
          ? "A connection was started but did not finish. The owner can retry it under Settings, WhatsApp."
          : "Connect the business's own WhatsApp number (Embedded Signup), from Settings, WhatsApp.",
    },
    {
      key: "token",
      label: "Number has its own access token",
      done: r.phoneNumbers > 0 && r.numbersWithToken === r.phoneNumbers,
      required: true,
      hint: "Store the number's access token so replies are sent as this business.",
    },
    {
      key: "owner",
      label: "Owner can log in",
      done: r.hasOwnerLogin,
      required: true,
      hint: "Create the owner's dashboard login with the create-staff script.",
    },
    {
      key: "knowledge",
      label: "Menu items or bookable services entered",
      done: r.menuItems + r.bookableServices > 0,
      required: true,
      hint: "Enter the menu, or services with their length, in the dashboard's Menu screen.",
    },
    {
      key: "hours",
      label: "Opening hours set",
      done: r.hasOpeningHours,
      required: true,
      hint: "Set the weekly opening hours (they also decide when bookings are possible).",
    },
    {
      key: "alerts",
      label: "Owner's alert number set",
      done: r.hasAlertPhone,
      required: true,
      hint: "Add the owner's WhatsApp number under Settings so new orders and handoffs reach them.",
    },
    {
      key: "limit",
      label: "Daily AI limit set",
      done: r.hasCostLimit,
      required: true,
      hint: "Set a daily AI cost limit so a runaway chat cannot run up a bill.",
    },
    {
      key: "message",
      label: "A customer message has arrived",
      done: r.hasCustomerMessage,
      required: true,
      hint: "Send a test message from a phone to check the whole path works.",
    },
    {
      key: "faq",
      label: "Questions and policies added",
      done: r.faqsAndPolicies > 0,
      required: false,
      hint: "Add delivery, payment and other policies customers ask about.",
    },
    {
      key: "order",
      label: "First order captured",
      done: r.hasOrder,
      required: false,
      hint: "Place a test order end to end.",
    },
  ];
}

/** How many of the required steps are done, out of how many. */
export function checklistProgress(items: ChecklistItem[]): { done: number; total: number } {
  const required = items.filter((i) => i.required);
  return { done: required.filter((i) => i.done).length, total: required.length };
}

/** A business is ready to go live when every required step is done. */
export const isReadyToGoLive = (items: ChecklistItem[]) => {
  const { done, total } = checklistProgress(items);
  return done === total;
};

/** The Onboarding screen: how far each business is from being ready to go live. */
export function onboardingBody(rows: ClientSetupRow[]) {
  const lists = rows.map((r) => ({ row: r, items: setupChecklist(r) }));
  const ready = lists.filter((l) => isReadyToGoLive(l.items)).length;

  return html`<h1>Onboarding</h1>
    <p class="muted">
      What can be checked automatically. The steps that cannot (the signed agreement, Meta's
      approvals, training the owner) are in <code>docs/onboarding-checklist.md</code>.
    </p>
    ${
      lists.length === 0
        ? html`<p class="card muted">No businesses yet.</p>`
        : html`<p>${ready} of ${lists.length} ready to go live.</p>
            <div class="card scroll">
              <table class="data">
                <thead>
                  <tr>
                    <th>Business</th>
                    <th>Progress</th>
                    <th>Still to do</th>
                    <th>Also worth doing</th>
                  </tr>
                </thead>
                <tbody>
                  ${lists.map(({ row, items }) => {
                    const progress = checklistProgress(items);
                    const todo = items.filter((i) => i.required && !i.done);
                    const extra = items.filter((i) => !i.required && !i.done);
                    return html`<tr>
                      <td>
                        <strong>${row.name}</strong>
                        <div class="muted small">${row.slug}</div>
                      </td>
                      <td class="num">
                        <span class="${todo.length === 0 ? "good" : ""}"
                          >${progress.done} of ${progress.total}</span
                        >
                      </td>
                      <td>
                        ${
                          todo.length === 0
                            ? html`<span class="good">Ready to go live</span>`
                            : html`<ul>
                                ${todo.map(
                                  (i) => html`<li><strong>${i.label}.</strong> ${i.hint}</li>`,
                                )}
                              </ul>`
                        }
                      </td>
                      <td class="muted">
                        ${
                          extra.length === 0
                            ? "Nothing"
                            : html`<ul>
                                ${extra.map((i) => html`<li>${i.label}</li>`)}
                              </ul>`
                        }
                      </td>
                    </tr>`;
                  })}
                </tbody>
              </table>
            </div>`
    }`;
}
