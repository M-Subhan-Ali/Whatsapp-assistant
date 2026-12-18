import { cleanText, type Errors, type RawForm } from "./knowledge-input.ts";
import { validatePassword } from "./passwords.ts";

/**
 * Checking what an owner types on the Settings screen: business details, alert preferences
 * and new staff logins. Pure functions, so every rule is testable without a database.
 */

/** The languages the assistant can be set to answer in by default. */
export const LANGUAGES: { code: string; label: string }[] = [
  { code: "ur", label: "Urdu (اردو)" },
  { code: "ur-Latn", label: "Roman Urdu" },
  { code: "en", label: "English" },
];

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/** Every timezone name this server knows, e.g. "Asia/Karachi". */
export function knownTimeZones(): string[] {
  return Intl.supportedValuesOf("timeZone");
}

export type BusinessSettings = { name: string; timezone: string; defaultLanguage: string };

export function validateBusinessForm(
  form: RawForm,
): { ok: true; value: BusinessSettings } | { ok: false; errors: Errors } {
  const errors: Errors = {};

  const name = cleanText(form.name);
  if (!name) errors.name = "Please enter the business name.";
  else if (name.length > 80) errors.name = "Keep the name under 80 characters.";

  const timezone = (form.timezone ?? "").trim();
  if (!knownTimeZones().includes(timezone)) {
    errors.timezone = "Choose a timezone from the list, for example Asia/Karachi.";
  }

  const defaultLanguage = (form.defaultLanguage ?? "").trim();
  if (!LANGUAGES.some((l) => l.code === defaultLanguage)) {
    errors.defaultLanguage = "Choose one of the languages in the list.";
  }

  return Object.keys(errors).length > 0
    ? { ok: false, errors }
    : { ok: true, value: { name, timezone, defaultLanguage } };
}

// ---------------------------------------------------------------- alerts

export type AlertPrefs = {
  newOrders: boolean;
  handoffs: boolean;
  dailySummary: boolean;
  /** Where alerts are sent, in international form like +923001234567. Null until set. */
  phone: string | null;
};

export const DEFAULT_ALERT_PREFS: AlertPrefs = {
  newOrders: true,
  handoffs: true,
  dailySummary: false,
  phone: null,
};

/** Reads the alert preferences out of a business's stored settings, filling gaps with defaults. */
export function parseAlertPrefs(settings: unknown): AlertPrefs {
  const raw = (settings as { alerts?: Record<string, unknown> } | null)?.alerts;
  const flag = (value: unknown, fallback: boolean) =>
    typeof value === "boolean" ? value : fallback;
  return {
    newOrders: flag(raw?.newOrders, DEFAULT_ALERT_PREFS.newOrders),
    handoffs: flag(raw?.handoffs, DEFAULT_ALERT_PREFS.handoffs),
    dailySummary: flag(raw?.dailySummary, DEFAULT_ALERT_PREFS.dailySummary),
    phone: typeof raw?.phone === "string" && raw.phone ? raw.phone : null,
  };
}

/** "0300 1234567", "+92 300 1234567" or "923001234567" into "+923001234567"; null if not a number. */
export function normalizePhone(text: string): string | null {
  const compact = text.replace(/[\s\-().]/g, "");
  const digits = compact.startsWith("+") ? compact.slice(1) : compact;
  if (!/^\d+$/.test(digits)) return null;
  // A Pakistani mobile written the local way: 03001234567.
  if (!compact.startsWith("+") && /^03\d{9}$/.test(digits)) return `+92${digits.slice(1)}`;
  if (compact.startsWith("+") || /^92\d{10}$/.test(digits)) {
    return digits.length >= 8 && digits.length <= 15 && !digits.startsWith("0")
      ? `+${digits}`
      : null;
  }
  return null;
}

const isChecked = (v: string | undefined) => v === "on" || v === "true";

export function validateAlertForm(
  form: RawForm,
): { ok: true; value: AlertPrefs } | { ok: false; errors: Errors } {
  const raw = (form.phone ?? "").trim();
  let phone: string | null = null;
  if (raw) {
    phone = normalizePhone(raw);
    if (!phone) {
      return {
        ok: false,
        errors: { phone: "Enter a WhatsApp number like +923001234567 or 03001234567." },
      };
    }
  }
  return {
    ok: true,
    value: {
      newOrders: isChecked(form.newOrders),
      handoffs: isChecked(form.handoffs),
      dailySummary: isChecked(form.dailySummary),
      phone,
    },
  };
}

// ---------------------------------------------------------------- staff

export type NewStaff = { email: string; role: "owner" | "staff"; password: string };

export function validateNewStaffForm(
  form: RawForm,
): { ok: true; value: NewStaff } | { ok: false; errors: Errors } {
  const errors: Errors = {};
  const email = (form.email ?? "").trim();
  if (!isValidEmail(email)) errors.email = "That does not look like an email address.";

  const role = form.role;
  if (role !== "owner" && role !== "staff") errors.role = "Choose Staff or Owner.";

  const password = form.password ?? "";
  const problem = validatePassword(password);
  if (problem) errors.password = problem;

  return Object.keys(errors).length > 0
    ? { ok: false, errors }
    : { ok: true, value: { email, role: role as "owner" | "staff", password } };
}
