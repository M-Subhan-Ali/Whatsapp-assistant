import { formatMoney } from "./prompt.ts";

/**
 * WhatsApp interactive messages: reply buttons (up to 3 taps) and lists (up to 10 rows).
 * They replace "type yes to confirm" and "type the item name" with one tap, which means fewer
 * messages in each direction. WhatsApp enforces hard length limits, applied here so that a
 * long item name cannot make a send fail.
 */

export type InteractiveButtons = {
  kind: "buttons";
  body: string;
  buttons: { id: string; title: string }[];
};

export type InteractiveList = {
  kind: "list";
  body: string;
  /** Label of the button that opens the list. */
  buttonText: string;
  rows: { id: string; title: string; description?: string }[];
};

export type Interactive = InteractiveButtons | InteractiveList;

export const INTERACTIVE_LIMITS = {
  body: 1024,
  buttons: 3,
  buttonTitle: 20,
  listButton: 20,
  rows: 10,
  rowTitle: 24,
  rowDescription: 72,
  id: 256,
} as const;

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Trims text to WhatsApp's limits and checks counts. Throws on shapes WhatsApp would reject. */
export function normalizeInteractive(input: Interactive): Interactive {
  const L = INTERACTIVE_LIMITS;
  const body = clip(input.body, L.body);
  if (!body) throw new Error("interactive message needs a body");

  const ids = new Set<string>();
  const unique = (id: string) => {
    if (!id || id.length > L.id) throw new Error("interactive option needs an id (max 256 chars)");
    if (ids.has(id)) throw new Error(`duplicate interactive option id: ${id}`);
    ids.add(id);
    return id;
  };

  if (input.kind === "buttons") {
    if (input.buttons.length < 1 || input.buttons.length > L.buttons) {
      throw new Error(`buttons: need 1 to ${L.buttons}`);
    }
    return {
      kind: "buttons",
      body,
      buttons: input.buttons.map((b) => ({
        id: unique(b.id),
        title: clip(b.title, L.buttonTitle),
      })),
    };
  }

  if (input.rows.length < 1) throw new Error("list: need at least 1 row");
  return {
    kind: "list",
    body,
    buttonText: clip(input.buttonText, L.listButton),
    rows: input.rows.slice(0, L.rows).map((r) => ({
      id: unique(r.id),
      title: clip(r.title, L.rowTitle),
      ...(r.description ? { description: clip(r.description, L.rowDescription) } : {}),
    })),
  };
}

/** Plain-text version, saved with the message and used wherever buttons cannot be shown. */
export function interactiveToText(input: Interactive): string {
  const options = input.kind === "buttons" ? input.buttons : input.rows;
  return `${input.body}\n\n${options.map((o, i) => `${i + 1}. ${o.title}`).join("\n")}`;
}

type Lang = "urdu" | "roman_urdu" | "english";

const CONFIRM_LABELS: Record<Lang, [string, string, string]> = {
  english: ["Yes, confirm", "Change order", "Cancel"],
  roman_urdu: ["Haan, confirm", "Change karein", "Cancel"],
  urdu: ["ہاں، کنفرم", "تبدیلی کریں", "منسوخ"],
};

/** The middle button under a booking summary says "time", not "order". */
const BOOKING_CHANGE_LABEL: Record<Lang, string> = {
  english: "Change time",
  roman_urdu: "Time badlein",
  urdu: "وقت بدلیں",
};

const MENU_BUTTON: Record<Lang, string> = {
  english: "View menu",
  roman_urdu: "Menu dekhein",
  urdu: "مینو دیکھیں",
};

/**
 * Confirm / Change / Cancel under an order summary. The confirm label is worded so that it
 * counts as an explicit yes when the customer taps it (see isExplicitYes).
 */
export function confirmationButtons(
  body: string,
  language: Lang = "english",
  subject: "order" | "booking" = "order",
): Interactive {
  const [yes, orderChange, cancel] = CONFIRM_LABELS[language];
  const change = subject === "booking" ? BOOKING_CHANGE_LABEL[language] : orderChange;
  return normalizeInteractive({
    kind: "buttons",
    body,
    buttons: [
      { id: "confirm_yes", title: yes },
      { id: "confirm_change", title: change },
      { id: "confirm_cancel", title: cancel },
    ],
  });
}

/** A tap-to-choose list of menu items, with the price on each row. */
export function menuList(
  body: string,
  items: { id: string; name: string; priceMinor?: number | null; description?: string | null }[],
  currency: string,
  language: Lang = "english",
): Interactive {
  return normalizeInteractive({
    kind: "list",
    body,
    buttonText: MENU_BUTTON[language],
    rows: items.map((i) => ({
      id: i.id,
      title: i.name,
      description: [
        i.priceMinor == null ? null : formatMoney(i.priceMinor, currency),
        i.description,
      ]
        .filter(Boolean)
        .join(" · "),
    })),
  });
}
