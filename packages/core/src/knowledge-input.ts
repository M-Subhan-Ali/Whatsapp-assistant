import { DAYS, type Day, type WeeklyHours } from "./business-hours.ts";

/**
 * Turning what an owner types into clean menu and knowledge entries. Everything the assistant
 * says about the business comes from these entries, so they are checked strictly here: prices
 * become whole paisa, nicknames become tidy lists, opening hours become a validated week.
 */

export type EditableKind = "menu_item" | "service" | "faq" | "policy";

export type ValidItem = {
  kind: EditableKind;
  name: string;
  description: string | null;
  /** In paisa (rupees x 100). */
  priceMinor: number | null;
  durationMinutes: number | null;
  /** Services: minutes kept free after each booking. 0 for everything else, and for no gap. */
  bufferMinutes: number;
  available: boolean;
  /** Extra data stored with the item: customer nicknames for menu items and services. */
  data: { aliases?: string[] };
};

export type Errors = Record<string, string>;

const MAX_RUPEES = 1_000_000;
/** The longest gap an owner can keep after a booking. The database enforces the same limit. */
export const MAX_BUFFER_MINUTES = 240;
const MAX_ALIASES = 10;
const MAX_ALIAS_LENGTH = 40;

/** Removes control characters and tidies whitespace, so odd pasted text cannot break a prompt. */
export function cleanText(text: string | undefined, keepNewlines = false): string {
  // Drop control characters, but keep tab (9), newline (10) and carriage return (13).
  const stripped = [...(text ?? "")]
    .filter((ch) => {
      const code = ch.codePointAt(0)!;
      return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    })
    .join("");
  return keepNewlines
    ? stripped
        .replace(/\r\n?/g, "\n")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
    : stripped.replace(/\s+/g, " ").trim();
}

/**
 * "450", "450.50", "Rs 1,250" or "450/-" into paisa. Done with string arithmetic, not floating
 * point, so 19.99 can never become 1998 or 2000.
 */
export function parsePriceToMinor(
  text: string | undefined,
): { ok: true; minor: number } | { ok: false; message: string } {
  const cleaned = (text ?? "")
    .trim()
    .replace(/^(?:rs\.?|pkr)\s*/i, "")
    .replace(/\/-$/, "")
    .replace(/,/g, "")
    .trim();
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!m) return { ok: false, message: "Enter the price as a number, for example 450 or 450.50." };
  const whole = Number(m[1]);
  const minor = whole * 100 + Number((m[2] ?? "").padEnd(2, "0") || 0);
  if (minor <= 0) return { ok: false, message: "Enter a price above 0." };
  if (whole > MAX_RUPEES)
    return { ok: false, message: "That price looks too high. Please check it." };
  return { ok: true, minor };
}

/** Rupees as typed back into a form: 45000 paisa is "450", 45050 is "450.50". */
export function minorToInput(minor: number | null): string {
  if (minor == null) return "";
  const whole = Math.floor(minor / 100);
  const frac = minor % 100;
  return frac === 0 ? String(whole) : `${whole}.${String(frac).padStart(2, "0")}`;
}

/** Customer nicknames, comma or line separated, deduplicated and limited. */
export function parseAliases(
  text: string | undefined,
): { ok: true; aliases: string[] } | { ok: false; message: string } {
  const seen = new Set<string>();
  const aliases: string[] = [];
  for (const part of cleanText(text, true).split(/[,،\n]/)) {
    const alias = cleanText(part);
    if (!alias || seen.has(alias.toLowerCase())) continue;
    if (alias.length > MAX_ALIAS_LENGTH) {
      return { ok: false, message: `Each nickname must be under ${MAX_ALIAS_LENGTH} characters.` };
    }
    seen.add(alias.toLowerCase());
    aliases.push(alias);
  }
  if (aliases.length > MAX_ALIASES) {
    return { ok: false, message: `Use at most ${MAX_ALIASES} nicknames.` };
  }
  return { ok: true, aliases };
}

const LIMITS: Record<
  EditableKind,
  { name: number; description: number; descriptionRequired: boolean }
> = {
  menu_item: { name: 80, description: 300, descriptionRequired: false },
  service: { name: 80, description: 300, descriptionRequired: false },
  faq: { name: 120, description: 1000, descriptionRequired: true },
  policy: { name: 120, description: 1000, descriptionRequired: true },
};

export type RawForm = Record<string, string | undefined>;

const isChecked = (v: string | undefined) => v === "on" || v === "true";

/** Checks the form for one kind of entry. Returns clean values, or an error per field. */
export function validateItemForm(
  kind: EditableKind,
  form: RawForm,
): { ok: true; value: ValidItem } | { ok: false; errors: Errors } {
  const limits = LIMITS[kind];
  const errors: Errors = {};

  const name = cleanText(form.name);
  if (!name) errors.name = "Please enter a name.";
  else if (name.length > limits.name)
    errors.name = `Keep the name under ${limits.name} characters.`;

  const description = cleanText(form.description, true);
  if (limits.descriptionRequired && !description) errors.description = "Please enter some text.";
  else if (description.length > limits.description) {
    errors.description = `Keep this under ${limits.description} characters.`;
  }

  let priceMinor: number | null = null;
  const hasPrice = kind === "menu_item" || kind === "service";
  if (hasPrice) {
    const raw = (form.price ?? "").trim();
    if (!raw && kind === "service") {
      priceMinor = null; // a service may be priced on enquiry
    } else {
      const price = parsePriceToMinor(raw);
      if (price.ok) priceMinor = price.minor;
      else errors.price = raw ? price.message : "Please enter a price.";
    }
  }

  let durationMinutes: number | null = null;
  if (kind === "service") {
    const raw = (form.duration ?? "").trim();
    const minutes = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
    if (!(minutes >= 5 && minutes <= 600))
      errors.duration = "Enter the length in minutes, from 5 to 600.";
    else durationMinutes = minutes;
  }

  // The gap kept free after a booking. Blank means none.
  let bufferMinutes = 0;
  if (kind === "service") {
    const raw = (form.buffer ?? "").trim();
    if (raw) {
      const minutes = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
      if (!(minutes >= 0 && minutes <= MAX_BUFFER_MINUTES))
        errors.buffer = `Enter minutes from 0 to ${MAX_BUFFER_MINUTES}, or leave it empty for no gap.`;
      else bufferMinutes = minutes;
    }
  }

  const data: ValidItem["data"] = {};
  if (hasPrice) {
    const aliases = parseAliases(form.aliases);
    if (aliases.ok) {
      if (aliases.aliases.length > 0) data.aliases = aliases.aliases;
    } else errors.aliases = aliases.message;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      kind,
      name,
      description: description || null,
      priceMinor,
      durationMinutes,
      bufferMinutes,
      available: isChecked(form.available),
      data,
    },
  };
}

// ---------------------------------------------------------------- opening hours

/** Monday first, the way owners think of the week. */
export const WEEK_ORDER: readonly Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

const DAY_LABEL: Record<Day, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

export const DAY_FULL: Record<Day, string> = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};

/** "9:5" is not a time; "09:05" is. A closing time may be 24:00 (midnight). */
function parseTime(text: string | undefined, allow24: boolean): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec((text ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (min > 59) return null;
  if (h === 24 && min === 0 && allow24) return "24:00";
  if (h > 23) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/**
 * Reads the opening-hours form: for each day a "closed" box and open and close times. A closing
 * time earlier than the opening time means the shift runs past midnight, which is allowed.
 */
export function validateHoursForm(
  form: RawForm,
): { ok: true; week: WeeklyHours } | { ok: false; errors: Errors } {
  const errors: Errors = {};
  const week: WeeklyHours = {};
  let openDays = 0;

  for (const day of DAYS) {
    if (isChecked(form[`${day}_closed`])) {
      week[day] = null;
      continue;
    }
    const open = parseTime(form[`${day}_open`], false);
    const close = parseTime(form[`${day}_close`], true);
    if (!open || !close) {
      errors[day] = "Enter both times like 12:00, or tick Closed.";
    } else if (open === close) {
      errors[day] = "Opening and closing time cannot be the same.";
    } else {
      week[day] = [open, close];
      openDays += 1;
    }
  }
  if (Object.keys(errors).length === 0 && openDays === 0) {
    errors.week = "Choose at least one day when you are open.";
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, week };
}

/**
 * The week in words, for the assistant and the owner: consecutive days with the same hours are
 * grouped, e.g. "Mon–Thu 12:00–23:30; Fri 14:30–23:30; Sat–Sun 12:00–23:30".
 */
export function describeWeeklyHours(week: WeeklyHours): string {
  const key = (d: Day) => (week[d] ? `${week[d]![0]}–${week[d]![1]}` : "closed");
  const groups: { from: Day; to: Day; text: string }[] = [];
  for (const day of WEEK_ORDER) {
    const last = groups.at(-1);
    if (last && last.text === key(day)) last.to = day;
    else groups.push({ from: day, to: day, text: key(day) });
  }
  return groups
    .map(
      (g) =>
        `${g.from === g.to ? DAY_LABEL[g.from] : `${DAY_LABEL[g.from]}–${DAY_LABEL[g.to]}`} ${g.text}`,
    )
    .join("; ");
}
