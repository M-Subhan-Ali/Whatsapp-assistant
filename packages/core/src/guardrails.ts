/**
 * Last line of defence between the model and the customer. Prompts ask for short, accurate
 * replies; this code checks that they are. It only looks at the finished reply, so it works
 * the same for every model.
 */

const NUMBER = String.raw`(\d[\d,]*(?:\.\d{1,2})?)`;
// "Rs 450", "Rs. 1,060", "PKR 2500" and "450 rupees", "450 rupay", "450 روپے".
const AMOUNT = new RegExp(
  String.raw`(?:\brs\.?|\bpkr|₨)\s*${NUMBER}|${NUMBER}\s*(?:\brs\b|rupees?\b|rupay\b|rupaye\b|\bpkr\b|روپے|روپیہ)`,
  "giu",
);

/** Every money amount mentioned in a text, in minor units (paisa). */
export function extractAmountsMinor(text: string): number[] {
  const found: number[] = [];
  for (const m of text.matchAll(AMOUNT)) {
    const raw = (m[1] ?? m[2])!.replace(/,/g, "");
    const value = Number.parseFloat(raw);
    if (Number.isFinite(value)) found.push(Math.round(value * 100));
  }
  return found;
}

export type GuardInput = {
  text: string;
  /** Amounts the reply may mention: menu prices, policy amounts, and what the tools returned. */
  knownAmountsMinor: ReadonlySet<number>;
  /** True if the chat was already with a human before this turn: the bot must say nothing. */
  handedOffBeforeTurn: boolean;
  maxChars?: number;
  maxLines?: number;
};

export type GuardResult =
  { action: "send"; text: string } | { action: "silent" } | { action: "retry"; problems: string[] };

export const MAX_REPLY_CHARS = 700;
export const MAX_REPLY_LINES = 12;

/** Decides whether a reply may be sent, must be silent, or must be rewritten. */
export function checkReply(input: GuardInput): GuardResult {
  if (input.handedOffBeforeTurn) return { action: "silent" };

  const text = input.text.trim();
  const problems: string[] = [];

  const unknown = [...new Set(extractAmountsMinor(text))].filter(
    (a) => !input.knownAmountsMinor.has(a),
  );
  if (unknown.length > 0) {
    const shown = unknown.map((a) => `Rs ${a / 100}`).join(", ");
    problems.push(
      `it mentions ${shown}, which is not a menu price or a tool result. Only quote prices and totals from the menu or from the tools`,
    );
  }

  const lines = text.split(/\r?\n/).filter((l) => l.trim()).length;
  if (
    text.length > (input.maxChars ?? MAX_REPLY_CHARS) ||
    lines > (input.maxLines ?? MAX_REPLY_LINES)
  ) {
    problems.push("it is too long. Keep it to a few short lines");
  }

  return problems.length > 0 ? { action: "retry", problems } : { action: "send", text };
}
