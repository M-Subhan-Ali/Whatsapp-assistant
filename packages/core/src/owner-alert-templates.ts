/**
 * The messages the owner gets on WhatsApp when something needs them: a new order or a chat
 * handed over to a person.
 *
 * Inside 24 hours of the owner last messaging the business number, the text is sent as an
 * ordinary message. After that WhatsApp only allows an approved template, so the same text is
 * sent as a template. One definition serves both, so the two can never drift apart.
 *
 * These are the exact names, languages and bodies to submit to Meta for approval (category
 * "Utility"). Changing a body here means submitting a new version there.
 */

export type OwnerAlertKind = "new_order" | "handoff" | "daily_summary";
export type AlertLanguage = "en" | "ur";

export type AlertTemplate = {
  /** The template's name at Meta. Lower case and underscores only. */
  name: string;
  language: AlertLanguage;
  /** Body text with {{1}}, {{2}}... placeholders, exactly as submitted to Meta. */
  body: string;
};

export const OWNER_ALERT_TEMPLATES: Record<OwnerAlertKind, Record<AlertLanguage, AlertTemplate>> = {
  // {{1}} customer, {{2}} number of items, {{3}} total
  new_order: {
    en: {
      name: "owner_new_order",
      language: "en",
      body: "New order from {{1}}: {{2}} item(s), total {{3}}. Open your dashboard to handle it.",
    },
    ur: {
      name: "owner_new_order",
      language: "ur",
      body: "نیا آرڈر از {{1}}: {{2}} آئٹم، کل {{3}}۔ سنبھالنے کے لیے ڈیش بورڈ کھولیں۔",
    },
  },
  // {{1}} customer, {{2}} why
  handoff: {
    en: {
      name: "owner_handoff",
      language: "en",
      body: "Customer {{1}} needs a person: {{2}}. Open your dashboard to reply.",
    },
    ur: {
      name: "owner_handoff",
      language: "ur",
      body: "توجہ: {{1}} کو آپ کی مدد چاہیے: {{2}}۔ جواب دینے کے لیے ڈیش بورڈ کھولیں۔",
    },
  },
  // {{1}} orders today, {{2}} sales today, {{3}} chats today, {{4}} chats still needing a person
  daily_summary: {
    en: {
      name: "owner_daily_summary",
      language: "en",
      body: "Today's summary: {{1}} order(s), sales {{2}}, {{3}} chat(s). {{4}} still need a person. Open your dashboard for details.",
    },
    ur: {
      name: "owner_daily_summary",
      language: "ur",
      body: "آج کا خلاصہ: {{1}} آرڈر، فروخت {{2}}، {{3}} چیٹ۔ {{4}} کو اب بھی آپ کی ضرورت ہے۔ تفصیل کے لیے ڈیش بورڈ کھولیں۔",
    },
  },
};

/** Handoff reasons in plain words, for the {{2}} of the handoff alert. */
export const HANDOFF_REASON_WORDS: Record<string, Record<AlertLanguage, string>> = {
  complaint: { en: "a complaint", ur: "شکایت" },
  refund: { en: "a refund request", ur: "رقم کی واپسی کی درخواست" },
  requested_person: { en: "they asked for a person", ur: "وہ کسی انسان سے بات کرنا چاہتے ہیں" },
  failed_attempts: { en: "the assistant could not understand", ur: "اسسٹنٹ بات نہیں سمجھ سکا" },
  tool_error: { en: "a technical problem", ur: "تکنیکی مسئلہ" },
  other: { en: "other", ur: "دیگر" },
};

/** The alert language for a business: Urdu if that is its language, English for everything else. */
export function pickAlertLanguage(code: string | null | undefined): AlertLanguage {
  return code === "ur" ? "ur" : "en";
}

/**
 * Makes a value safe to put in a template. WhatsApp refuses empty values, line breaks, tabs
 * and long runs of spaces, and a customer's name or a note can contain any of those.
 */
export function cleanTemplateParam(value: string | null | undefined, max = 60): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "-";
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Fills the {{1}}, {{2}}... of a template body. */
export function renderAlertTemplate(template: AlertTemplate, params: string[]): string {
  return template.body.replace(/\{\{(\d+)\}\}/g, (_, n: string) => params[Number(n) - 1] ?? "-");
}
