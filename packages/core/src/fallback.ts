import { detectLanguage } from "./language.ts";

const NOTICE = {
  urdu: "آپ کا پیغام مل گیا ہے۔ ہمیں تھوڑی دیر ہو رہی ہے، ہم جلد جواب دیں گے۔",
  roman_urdu: "Aap ka paigham mil gaya hai. Humein thori der ho rahi hai, hum jald jawab denge.",
  english: "Thanks for your message. We're a little slow right now and will reply soon.",
} as const;

const TEXT_ONLY = {
  roman_urdu:
    "Abhi hum sirf likhe hue paigham samajh sakte hain. Meharbani karke likh kar batayein.",
  english: "I can only read written messages right now. Please type your message.",
} as const;

/** Reply to a voice note, photo or other message with no readable text (until voice is supported). */
export function textOnlyNotice(businessDefaultLanguage = "ur"): string {
  return businessDefaultLanguage === "en" ? TEXT_ONLY.english : TEXT_ONLY.roman_urdu;
}

/**
 * The short holding message sent when the AI cannot answer (provider down, budget used up).
 * It promises nothing specific: no time, no price, no order status.
 */
export function aiDownNotice(customerText: string, businessDefaultLanguage = "ur"): string {
  const detected = detectLanguage(customerText);
  if (detected === "urdu" || detected === "roman_urdu" || detected === "english") {
    return NOTICE[detected];
  }
  return businessDefaultLanguage === "en" ? NOTICE.english : NOTICE.roman_urdu;
}
