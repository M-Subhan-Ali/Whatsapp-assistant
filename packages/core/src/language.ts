export type CustomerLanguage = "urdu" | "roman_urdu" | "english" | "unknown";

/**
 * Rules placed in the prompt's static block. Customers in Pakistan mix three ways of writing:
 * Urdu script, Roman Urdu (Urdu typed in English letters) and English. The reply must feel
 * native to whichever one the customer just used.
 */
export const LANGUAGE_RULES = [
  "- Reply in the same script and language as the customer's latest message.",
  "  - Urdu script (اردو): reply in Urdu script.",
  "  - Roman Urdu (Urdu in English letters, e.g. 'biryani kitne ki hai'): reply in Roman Urdu. Do not switch to Urdu script.",
  "  - English: reply in English.",
  "- If the customer switches language, switch with them on the next reply. Never mix scripts inside one reply.",
  "- If the latest message has no words (a number, emoji or sticker), use the previous language, or the business default if there is none.",
  "- Register: polite and warm. Use 'aap' (آپ) for the customer, never 'tum' or 'tu'. Match their formality, but stay respectful. A short greeting such as 'Assalam o Alaikum' is fine once at the start of a chat.",
  "- Keep menu item names exactly as listed in the menu, in any language. Write prices and quantities as digits, for example 'Rs 450'.",
  "- Keep it simple. Prefer everyday words over formal or literary ones.",
].join("\n");

// Common Roman Urdu words. Words that are also common English words (do, me, to, he) are left out.
const ROMAN_URDU_WORDS = new Set([
  "kya",
  "hai",
  "hain",
  "hy",
  "ha",
  "ka",
  "ki",
  "ke",
  "ko",
  "mujhe",
  "mujhy",
  "chahiye",
  "chahye",
  "chaiye",
  "karo",
  "kar",
  "karna",
  "kardo",
  "nahi",
  "nahin",
  "nhi",
  "aap",
  "ap",
  "tum",
  "bhai",
  "bhaijan",
  "kitne",
  "kitna",
  "kitni",
  "kitnay",
  "ji",
  "jee",
  "acha",
  "achha",
  "theek",
  "thik",
  "bhej",
  "bhejo",
  "dena",
  "dijiye",
  "dedo",
  "mangwa",
  "mangwana",
  "wala",
  "wali",
  "abhi",
  "salam",
  "assalam",
  "walaikum",
  "shukriya",
  "lena",
  "lo",
  "mein",
  "se",
  "aur",
  "kab",
  "kahan",
  "kaise",
  "kaisay",
  "paisay",
  "paise",
  "rupay",
  "rupee",
  "ghar",
  "jaldi",
  "bohat",
  "bahut",
  "sirf",
  "agar",
  "lekin",
  "magar",
  "phir",
  "hum",
  "mera",
  "meri",
  "mere",
  "apka",
  "apki",
  "aapka",
  "aapki",
  "hoga",
  "hogi",
  "milega",
  "milegi",
  "banao",
  "bana",
  "khana",
  "wahan",
  "yahan",
  "kal",
  "aaj",
  "raat",
  "subha",
  "dopahar",
]);

/**
 * Cheap guess at the script/language of a message. Used as a hint in the prompt and in tests;
 * the model still decides what to write. Returns "unknown" when there is no wording to judge.
 */
export function detectLanguage(text: string): CustomerLanguage {
  const arabicScript = (text.match(/[؀-ۿݐ-ݿ]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (arabicScript === 0 && latin === 0) return "unknown";
  if (arabicScript >= latin) return "urdu";

  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const hits = words.filter((w) => ROMAN_URDU_WORDS.has(w)).length;
  return hits > 0 && hits / words.length >= 0.25 ? "roman_urdu" : "english";
}
