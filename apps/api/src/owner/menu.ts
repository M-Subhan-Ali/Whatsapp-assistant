import {
  can,
  DAY_FULL,
  formatMoney,
  minorToInput,
  WEEK_ORDER,
  type EditableKind,
  type Errors,
  type Role,
  type WeeklyHours,
} from "@app/core";
import type { KnowledgeRow } from "@app/db";
import { html } from "hono/html";
import { shorten } from "./format.ts";

/** The tabs on the Menu screen. Hours is an editable entry of its own, with its own form. */
export type MenuKind = EditableKind | "hours";

export const MENU_TABS: { kind: MenuKind; label: string; singular: string }[] = [
  { kind: "menu_item", label: "Menu", singular: "menu item" },
  { kind: "service", label: "Services", singular: "service" },
  { kind: "faq", label: "FAQs", singular: "question" },
  { kind: "policy", label: "Policies", singular: "policy" },
  { kind: "hours", label: "Opening hours", singular: "hours" },
];

export const isMenuKind = (v: unknown): v is MenuKind => MENU_TABS.some((t) => t.kind === v);
export const isEditableKind = (v: unknown): v is EditableKind => v !== "hours" && isMenuKind(v);

/** Messages shown after an action. Only these fixed texts can appear, never anything from the URL. */
export const MENU_NOTICES = {
  created: { kind: "ok", text: "Added. The assistant will use it from the next message." },
  updated: { kind: "ok", text: "Saved. The assistant will use the change from the next message." },
  hidden: { kind: "ok", text: "Marked as sold out. The assistant will no longer offer it." },
  shown: { kind: "ok", text: "Back in stock. The assistant can offer it again." },
  hours_saved: { kind: "ok", text: "Opening hours saved." },
  not_found: { kind: "error", text: "That entry could not be found." },
  not_allowed: { kind: "error", text: "That is not allowed." },
} as const;

export type MenuNoticeCode = keyof typeof MENU_NOTICES;
export const isMenuNotice = (v: unknown): v is MenuNoticeCode =>
  typeof v === "string" && Object.hasOwn(MENU_NOTICES, v);

const noticeBanner = (code: MenuNoticeCode | undefined) => {
  if (!code) return "";
  const n = MENU_NOTICES[code];
  return html`<p class="${n.kind === "ok" ? "notice" : "error"}" role="status">${n.text}</p>`;
};

const tabs = (current: MenuKind) =>
  html`<nav class="tabs" aria-label="Menu sections">
    ${MENU_TABS.map(
      (t) =>
        html`<a
          href="/owner/menu?kind=${t.kind}"
          ${t.kind === current ? html`aria-current="page"` : ""}
          >${t.label}</a
        >`,
    )}
  </nav>`;

// ---------------------------------------------------------------- the list

export type MenuPage = {
  kind: MenuKind;
  items: KnowledgeRow[];
  hours: KnowledgeRow | null;
  role: Role;
  currency: string;
  notice?: MenuNoticeCode;
};

function itemRow(item: KnowledgeRow, p: MenuPage) {
  const canToggle = item.kind === "menu_item" || item.kind === "service";
  const canEdit = can(p.role, "edit_menu");
  const aliases = ((item.data as { aliases?: unknown })?.aliases ?? []) as unknown[];
  return html`<li class="${item.available ? "" : "dim"}">
    <div>
      <strong>${item.name}</strong>
      ${item.available ? "" : html`<span class="badge status-cancelled">Sold out</span>`}
      ${item.description ? html`<div class="preview">${shorten(item.description, 160)}</div>` : ""}
      ${
        aliases.length
          ? html`<div class="muted small">Also called: ${aliases.map(String).join(", ")}</div>`
          : ""
      }
      ${item.durationMinutes ? html`<div class="muted small">${lengthText(item)}</div>` : ""}
    </div>
    <div class="row-actions">
      ${
        item.priceMinor != null
          ? html`<div class="amount">${formatMoney(item.priceMinor, p.currency)}</div>`
          : ""
      }
      ${
        canToggle
          ? html`<form class="inline" method="post" action="/owner/menu/${item.id}/availability">
              <input type="hidden" name="kind" value="${item.kind}" />
              <input type="hidden" name="available" value="${item.available ? "false" : "true"}" />
              <button type="submit" class="secondary">
                ${item.available ? "Mark sold out" : "Back in stock"}
              </button>
            </form>`
          : ""
      }
      ${canEdit ? html`<a class="button-link" href="/owner/menu/${item.id}/edit">Edit</a>` : ""}
    </div>
  </li>`;
}

export function menuBody(p: MenuPage) {
  const tab = MENU_TABS.find((t) => t.kind === p.kind)!;
  const canEdit = can(p.role, "edit_menu");

  if (p.kind === "hours") {
    return html`<h1>Menu and knowledge</h1>
      ${noticeBanner(p.notice)} ${tabs(p.kind)}
      <section class="card">
        <h2>Opening hours</h2>
        ${
          p.hours?.description
            ? html`<p>${p.hours.description}</p>`
            : html`<p class="muted">
                No opening hours set. The assistant treats the business as always open.
              </p>`
        }
        ${
          canEdit
            ? html`<p><a class="button-link" href="/owner/menu/hours">Edit opening hours</a></p>`
            : html`<p class="muted small">Only the owner can change the opening hours.</p>`
        }
      </section>`;
  }

  return html`<h1>Menu and knowledge</h1>
    ${noticeBanner(p.notice)} ${tabs(p.kind)}
    ${
      canEdit
        ? html`<p>
            <a class="button-link" href="/owner/menu/new?kind=${p.kind}">Add a ${tab.singular}</a>
          </p>`
        : html`<p class="muted small">
            You can mark items sold out or back in stock. Only the owner can change the menu.
          </p>`
    }
    ${
      p.items.length === 0
        ? html`<p class="card muted">Nothing here yet.</p>`
        : html`<div class="card">
            <ul class="rows">
              ${p.items.map((i) => itemRow(i, p))}
            </ul>
          </div>`
    }`;
}

// ---------------------------------------------------------------- the forms

type FieldOpts = {
  type?: string;
  hint?: string;
  rows?: number;
  maxlength?: number;
  inputmode?: string;
};

const field = (
  label: string,
  name: string,
  value: string,
  error: string | undefined,
  o: FieldOpts = {},
) =>
  html`<div class="field">
    <label for="${name}">${label}</label>
    ${
      o.rows
        ? html`<textarea
            id="${name}"
            name="${name}"
            rows="${o.rows}"
            maxlength="${o.maxlength ?? 1000}"
          >
${value}</textarea>`
        : html`<input
            id="${name}"
            name="${name}"
            type="${o.type ?? "text"}"
            value="${value}"
            maxlength="${o.maxlength ?? 200}"
            ${o.inputmode ? html`inputmode="${o.inputmode}"` : ""}
          />`
    }
    ${o.hint ? html`<div class="muted small">${o.hint}</div>` : ""}
    ${error ? html`<div class="field-error" role="alert">${error}</div>` : ""}
  </div>`;

export type ItemFormValues = {
  name: string;
  description: string;
  price: string;
  duration: string;
  buffer: string;
  aliases: string;
  available: boolean;
};

export const emptyItemForm = (): ItemFormValues => ({
  name: "",
  description: "",
  price: "",
  duration: "",
  buffer: "",
  aliases: "",
  available: true,
});

/** Form values for an existing entry, as the owner would type them. */
export function formValuesFor(item: KnowledgeRow): ItemFormValues {
  const aliases = ((item.data as { aliases?: unknown })?.aliases ?? []) as unknown[];
  return {
    name: item.name,
    description: item.description ?? "",
    price: minorToInput(item.priceMinor),
    duration: item.durationMinutes ? String(item.durationMinutes) : "",
    buffer: item.bufferMinutes > 0 ? String(item.bufferMinutes) : "",
    aliases: aliases.map(String).join(", "),
    available: item.available,
  };
}

export type ItemFormPage = {
  kind: EditableKind;
  values: ItemFormValues;
  errors: Errors;
  /** Where the form posts to. */
  action: string;
  editing: boolean;
  currency: string;
};

const NAME_LABEL: Record<EditableKind, string> = {
  menu_item: "Name",
  service: "Name",
  faq: "Question",
  policy: "Title",
};
const DESCRIPTION_LABEL: Record<EditableKind, string> = {
  menu_item: "Description (optional)",
  service: "Description (optional)",
  faq: "Answer",
  policy: "Details",
};

export function itemFormBody(p: ItemFormPage) {
  const tab = MENU_TABS.find((t) => t.kind === p.kind)!;
  const priced = p.kind === "menu_item" || p.kind === "service";
  const long = p.kind === "faq" || p.kind === "policy";
  return html`<p class="small"><a href="/owner/menu?kind=${p.kind}">← Back to ${tab.label}</a></p>
    <h1>${p.editing ? "Edit" : "Add"} ${tab.singular}</h1>
    ${
      Object.keys(p.errors).length
        ? html`<p class="error" role="alert">Please fix the highlighted fields.</p>`
        : ""
    }
    <form class="card" method="post" action="${p.action}">
      ${field(NAME_LABEL[p.kind], "name", p.values.name, p.errors.name, {
        maxlength: long ? 120 : 80,
      })}
      ${
        priced
          ? field(
              `Price (${p.currency === "PKR" ? "Rs" : p.currency})`,
              "price",
              p.values.price,
              p.errors.price,
              {
                inputmode: "decimal",
                maxlength: 12,
                hint:
                  p.kind === "service"
                    ? "Leave empty if the price depends on the job."
                    : "For example 450 or 450.50",
              },
            )
          : ""
      }
      ${
        p.kind === "service"
          ? field("Length (minutes)", "duration", p.values.duration, p.errors.duration, {
              inputmode: "numeric",
              maxlength: 3,
            })
          : ""
      }
      ${
        p.kind === "service"
          ? field(
              "Gap kept free after each booking (minutes, optional)",
              "buffer",
              p.values.buffer,
              p.errors.buffer,
              { inputmode: "numeric", maxlength: 3 },
            )
          : ""
      }
      ${field(
        DESCRIPTION_LABEL[p.kind],
        "description",
        p.values.description,
        p.errors.description,
        {
          rows: long ? 6 : 3,
          maxlength: long ? 1000 : 300,
        },
      )}
      ${
        priced
          ? field("Other names customers use", "aliases", p.values.aliases, p.errors.aliases, {
              maxlength: 400,
              hint: "Separate with commas, for example: biryani, murghi biryani. This helps the assistant find the item.",
            })
          : ""
      }
      ${
        priced
          ? html`<div class="field">
              <label class="check">
                <input
                  type="checkbox"
                  name="available"
                  ${p.values.available ? html`checked` : ""}
                />
                Available to customers
              </label>
            </div>`
          : html`<input type="hidden" name="available" value="on" />`
      }
      <p><button type="submit">${p.editing ? "Save changes" : `Add ${tab.singular}`}</button></p>
    </form>`;
}

// ---------------------------------------------------------------- opening hours form

export type HoursFormValues = Record<string, string>;

/** The form values for the current week, or sensible starting hours. */
export function hoursFormValues(week: WeeklyHours | null): HoursFormValues {
  const out: HoursFormValues = {};
  for (const day of WEEK_ORDER) {
    const range = week?.[day];
    if (week && !range) out[`${day}_closed`] = "on";
    out[`${day}_open`] = range?.[0] ?? "10:00";
    out[`${day}_close`] = range?.[1] ?? "22:00";
  }
  return out;
}

export type HoursFormPage = { values: HoursFormValues; errors: Errors };

export function hoursFormBody(p: HoursFormPage) {
  return html`<p class="small"><a href="/owner/menu?kind=hours">← Back to opening hours</a></p>
    <h1>Opening hours</h1>
    <p class="muted">
      Times are in your business's own timezone. A closing time earlier than the opening time means
      you stay open past midnight, for example 18:00 to 02:00.
    </p>
    ${
      Object.keys(p.errors).length
        ? html`<p class="error" role="alert">
            ${p.errors.week ?? "Please fix the highlighted days."}
          </p>`
        : ""
    }
    <form class="card" method="post" action="/owner/menu/hours">
      ${WEEK_ORDER.map(
        (day) =>
          html`<div class="hours-row">
            <strong class="hours-day">${DAY_FULL[day]}</strong>
            <input
              type="time"
              name="${day}_open"
              value="${p.values[`${day}_open`] ?? ""}"
              aria-label="${DAY_FULL[day]} opens"
            />
            <span>to</span>
            <input
              type="time"
              name="${day}_close"
              value="${p.values[`${day}_close`] ?? ""}"
              aria-label="${DAY_FULL[day]} closes"
            />
            <label class="check">
              <input
                type="checkbox"
                name="${day}_closed"
                ${p.values[`${day}_closed`] ? html`checked` : ""}
              />
              Closed
            </label>
            ${p.errors[day] ? html`<div class="field-error" role="alert">${p.errors[day]}</div>` : ""}
          </div>`,
      )}
      <p><button type="submit">Save opening hours</button></p>
    </form>`;
}

/** "45 min", or "45 min + 10 min gap after" when time is kept free after each booking. */
function lengthText(item: { durationMinutes: number | null; bufferMinutes: number }): string {
  const gap = item.bufferMinutes > 0 ? ` + ${item.bufferMinutes} min gap after` : "";
  return `${item.durationMinutes} min${gap}`;
}
