import { detectLanguage } from "./language.ts";

/** What to tell a customer whose voice note could not be used. */
export type VoiceProblem = "unclear" | "unsupported_format" | "too_long" | "unavailable";

const NOTICES: Record<VoiceProblem, { roman_urdu: string; english: string }> = {
  unclear: {
    roman_urdu:
      "Aap ki awaaz saaf sunai nahi di. Meharbani karke dobara bolein, ya likh kar bata dein.",
    english: "I couldn't hear that clearly. Please record it again, or type your message.",
  },
  unsupported_format: {
    roman_urdu:
      "Yeh audio file hum nahi sun sakte. Meharbani karke seedhi voice note bhejein, ya likh dein.",
    english: "I can't play that audio file. Please send a voice note, or type your message.",
  },
  too_long: {
    roman_urdu:
      "Yeh voice note kaafi lambi hai. Meharbani karke chhoti voice note bhejein, ya likh dein.",
    english: "That voice note is too long. Please send a shorter one, or type your message.",
  },
  unavailable: {
    roman_urdu: "Yeh voice note ab khul nahi rahi. Meharbani karke dobara bhej dein.",
    english: "I can't open that voice note any more. Please send it again.",
  },
};

/**
 * The reply for a voice note that cannot be used. A voice note has no typed words to detect a
 * language from, so `lastTypedText` (the customer's latest typed message, if any) decides,
 * falling back to the business's default. Urdu-script customers get Roman Urdu, which reads
 * the same way in WhatsApp.
 */
export function voiceNotice(
  problem: VoiceProblem,
  opts: { lastTypedText?: string; businessDefaultLanguage?: string } = {},
): string {
  const detected = opts.lastTypedText ? detectLanguage(opts.lastTypedText) : "unknown";
  const english =
    detected === "english" || (detected === "unknown" && opts.businessDefaultLanguage === "en");
  return english ? NOTICES[problem].english : NOTICES[problem].roman_urdu;
}
