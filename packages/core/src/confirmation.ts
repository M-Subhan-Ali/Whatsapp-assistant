/**
 * Decides whether a customer message is an explicit "yes" to an order summary.
 * Deliberately strict: the whole message must be agreement words, so "yes but remove the naan"
 * or "haan lekin raita nahi" does not count. A wrong "no" just makes the bot ask again;
 * a wrong "yes" places an order the customer did not approve.
 */

// Words that carry the agreement itself (English, Roman Urdu, Urdu script, emoji).
const STRONG = new Set([
  "yes",
  "y",
  "yeah",
  "yep",
  "yup",
  "ok",
  "okay",
  "confirm",
  "confirmed",
  "sure",
  "done",
  "ji",
  "jee",
  "haan",
  "han",
  "ha",
  "hn",
  "bilkul",
  "theek",
  "thik",
  "جی",
  "ہاں",
  "ٹھیک",
  "بالکل",
  "کنفرم",
  "اوکے",
  "👍",
  "✅",
]);

// Filler allowed around them ("yes please", "ji haan kar do", "ok go ahead").
const FILLER = new Set([
  "please",
  "pls",
  "plz",
  "it",
  "go",
  "ahead",
  "g",
  "hai",
  "kar",
  "karo",
  "kardo",
  "do",
  "dijiye",
  "dein",
  "order",
  "now",
  "the",
  "my",
  "ہے",
  "کر",
  "دیں",
  "دو",
  "کریں",
]);

const MAX_WORDS = 6;

export function isExplicitYes(text: string): boolean {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+|[👍✅]/gu) ?? [];
  if (words.length === 0 || words.length > MAX_WORDS) return false;
  if (!words.every((w) => STRONG.has(w) || FILLER.has(w))) return false;
  return words.some((w) => STRONG.has(w));
}
