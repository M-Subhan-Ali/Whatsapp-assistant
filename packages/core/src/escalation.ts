import { detectLanguage } from "./language.ts";

export type EscalationReason = "complaint" | "refund" | "requested_person";

// Checked in this order: a customer who asks for a person gets one, whatever else they said.
const RULES: { reason: EscalationReason; patterns: RegExp[] }[] = [
  {
    reason: "requested_person",
    patterns: [
      /\b(talk|speak|chat|connect)\b.{0,20}\b(human|person|owner|manager|someone|somebody|agent|staff)\b/,
      /\b(real|actual) (person|human)\b/,
      /\bhuman\b/,
      /\bcustomer (care|support|service)\b/,
      /\b(owner|manager|malik)\s+(se|say|ko)\b/,
      /\b(insaan|banda|kisi)\s+(se|say)\s+baat\b/,
      /\bbaat\s+karwa(o|do|en|ein)\b/,
      /مالک|مینیجر|انسان|کسی\s*سے\s*بات|بات\s*کروا/u,
    ],
  },
  {
    reason: "refund",
    patterns: [
      /\brefunds?\b/,
      /\bmoney back\b/,
      /\bchargeback\b/,
      /\b(paise|paisay|paisa|raqam)\s*(wapis|wapas|waapis)\b/,
      /\b(wapis|wapas|waapis)\s*(paise|paisay|paisa|raqam)\b/,
      /ریفنڈ|رقم\s*واپس|پیسے\s*واپس|واپس\s*پیسے/u,
    ],
  },
  {
    reason: "complaint",
    patterns: [
      /\bcomplain(t|ts|ing)?\b/,
      /\bshikay(a|e)t\b/,
      /\b(worst|terrible|horrible|disgusting)\b/,
      /\bfraud\b/,
      /\bcheat(ed|ing)?\b/,
      /\bdhoka\b/,
      /\b(bad|poor) (service|quality)\b/,
      /\b(not happy|unhappy)\b/,
      /\bkharab\b/,
      /\bbakwas\b/,
      /شکایت|دھوکہ|دھوکا|خراب|بکواس/u,
    ],
  },
];

/**
 * Cheap, deterministic check for messages that must go to a human: complaints, refund
 * demands and requests for a person. It runs before the AI, so it costs nothing and cannot
 * be talked out of it. When unsure it returns null and the AI (which can also hand off) decides.
 */
export function detectEscalation(text: string): EscalationReason | null {
  const t = text.toLowerCase();
  for (const rule of RULES) {
    if (rule.patterns.some((p) => p.test(t))) return rule.reason;
  }
  return null;
}

const NOTICE = {
  urdu: "آپ کا پیغام مالک تک پہنچا دیا گیا ہے۔ وہ جلد آپ سے رابطہ کریں گے۔",
  roman_urdu: "Aap ka paigham owner tak pohancha diya gaya hai. Woh jald aap se rabta karenge.",
  english: "I've passed your message to the owner. They'll get back to you shortly.",
} as const;

/** The short holding message sent when a chat is handed to the owner, in the customer's language. */
export function handoffNotice(customerText: string, businessDefaultLanguage = "ur"): string {
  const detected = detectLanguage(customerText);
  if (detected === "urdu" || detected === "roman_urdu" || detected === "english") {
    return NOTICE[detected];
  }
  return businessDefaultLanguage === "en" ? NOTICE.english : NOTICE.roman_urdu;
}
