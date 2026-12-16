/**
 * LLM cost. Providers bill in US dollars per million tokens. Because 1 token at $X per million
 * tokens costs exactly X millionths of a dollar, cost in "micros" (millionths of a USD) is just
 * tokens times the price: no division, no rounding drift.
 */

export type ModelPricing = {
  /** US dollars per million input tokens. */
  inputUsdPerMTok: number;
  /** US dollars per million output tokens. */
  outputUsdPerMTok: number;
};

/**
 * PLACEHOLDER prices, deliberately on the high side so the cost ceiling errs towards stopping
 * early. Replace with the chosen model's real prices once the model benchmark (Phase 4) is done.
 */
export const DEFAULT_PRICING: ModelPricing = { inputUsdPerMTok: 3, outputUsdPerMTok: 15 };

export type TokenUsage = { inputTokens: number; outputTokens: number };

/** Cost of one call in millionths of a USD, rounded up so tiny calls are never free. */
export function costMicros(usage: TokenUsage, pricing: ModelPricing = DEFAULT_PRICING): number {
  const micros =
    usage.inputTokens * pricing.inputUsdPerMTok + usage.outputTokens * pricing.outputUsdPerMTok;
  return Math.ceil(micros);
}

/** The two parts of a call's cost, for recording input and output usage separately. */
export function splitCostMicros(
  usage: TokenUsage,
  pricing: ModelPricing = DEFAULT_PRICING,
): { inputMicros: number; outputMicros: number } {
  return {
    inputMicros: Math.ceil(usage.inputTokens * pricing.inputUsdPerMTok),
    outputMicros: Math.ceil(usage.outputTokens * pricing.outputUsdPerMTok),
  };
}

/** US cents to micros: a client's daily ceiling is stored in cents. */
export const centsToMicros = (cents: number) => cents * 10_000;
