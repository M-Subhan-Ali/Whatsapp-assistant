/**
 * What WhatsApp charges per message, by Meta's pricing category (utility, marketing,
 * authentication, service...). The numbers come from Meta's official rate card for the country
 * you are billed in, and they change, so they are never written into the code: they are set in
 * the environment (WHATSAPP_RATES_USD) and left empty until you have Meta's current card. With no
 * rate for a category, a billable message is still counted, its price just stays unknown.
 */

/** US dollars per message, by Meta's pricing category. */
export type WaRateCard = Record<string, number>;

/**
 * Reads the rate card from JSON like {"utility": 0.0053, "marketing": 0.0107}. Empty means "no
 * rates set" (null). Anything malformed throws, so a typo is caught at startup, not as wrong bills.
 */
export function parseWaRateCard(text: string | undefined): WaRateCard | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('WHATSAPP_RATES_USD must be JSON like {"utility": 0.0053}');
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error('WHATSAPP_RATES_USD must be a JSON object like {"utility": 0.0053}');
  }
  const card: WaRateCard = {};
  for (const [category, usd] of Object.entries(parsed)) {
    if (!/^[a-z_]+$/.test(category)) {
      throw new Error(`WHATSAPP_RATES_USD: "${category}" is not a Meta pricing category name`);
    }
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) {
      throw new Error(`WHATSAPP_RATES_USD: the rate for "${category}" must be a number of dollars`);
    }
    card[category] = usd;
  }
  return Object.keys(card).length > 0 ? card : null;
}

/**
 * The cost of one billable message in millionths of a USD, or null when it is not known (no rate
 * card, no category on the message, or no rate for that category).
 */
export function waMessageCostMicros(
  category: string | null | undefined,
  card: WaRateCard | null,
): number | null {
  if (!card || !category) return null;
  const usd = card[category.toLowerCase()];
  return usd === undefined ? null : Math.round(usd * 1_000_000);
}
