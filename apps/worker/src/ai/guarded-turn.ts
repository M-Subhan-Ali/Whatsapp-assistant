import { checkReply, extractAmountsMinor } from "@app/core";
import { runAiTurn, type AiTurnInput, type AiTurnResult } from "./run-turn.ts";

export type GuardedTurnInput = AiTurnInput & {
  /** Menu prices and policy amounts the reply may quote (tool results are added automatically). */
  knownAmountsMinor: Iterable<number>;
  /** True if the chat was with a human before this turn: nothing is sent. */
  handedOffBeforeTurn: boolean;
};

export type GuardedTurnResult =
  | { action: "send"; text: string; usage: { inputTokens: number; outputTokens: number } }
  | { action: "silent" }
  | {
      action: "failed";
      reason: "guardrail";
      problems: string[];
      /** Both attempts were billed, even though neither reply was sent. */
      usage: { inputTokens: number; outputTokens: number };
    }
  | { action: "failed"; reason: Extract<AiTurnResult, { ok: false }>["reason"]; error?: unknown };

/**
 * Runs an AI turn and checks the reply before it can reach the customer. If the reply quotes
 * a price nobody supplied, or is too long, the model gets one chance to rewrite it, told exactly
 * what was wrong. If it fails again the caller gets "failed" and should hand off to the owner,
 * so a wrong price is never sent.
 */
export async function runGuardedTurn(input: GuardedTurnInput): Promise<GuardedTurnResult> {
  if (input.handedOffBeforeTurn) return { action: "silent" };

  const known = new Set(input.knownAmountsMinor);
  const usage = { inputTokens: 0, outputTokens: 0 };
  let dynamicBlock = input.dynamicBlock;
  let problems: string[] = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const turn = await runAiTurn({ ...input, dynamicBlock });
    if (!turn.ok) return { action: "failed", reason: turn.reason, error: turn.error };

    usage.inputTokens += turn.usage.inputTokens;
    usage.outputTokens += turn.usage.outputTokens;
    // Whatever the tools said this turn (item prices, line totals, order total) is quotable.
    for (const amount of extractAmountsMinor(turn.toolOutputs)) known.add(amount);

    const verdict = checkReply({
      text: turn.text,
      knownAmountsMinor: known,
      handedOffBeforeTurn: false,
    });
    if (verdict.action === "send") return { action: "send", text: verdict.text, usage };
    if (verdict.action === "silent") return { action: "silent" };

    problems = verdict.problems;
    dynamicBlock = `${input.dynamicBlock}\n\n## Correction needed\nYour previous reply was rejected because ${problems.join("; and ")}. Write the reply again. Use the tools if you need a price or total.`;
  }
  return { action: "failed", reason: "guardrail", problems, usage };
}

/** Amounts a reply may quote from the menu: item prices and any "Rs N" written in policies. */
export function collectKnownAmounts(
  knowledge: { priceMinor?: number | null; description?: string | null }[],
): Set<number> {
  const known = new Set<number>();
  for (const item of knowledge) {
    if (item.priceMinor != null) known.add(item.priceMinor);
    for (const amount of extractAmountsMinor(item.description ?? "")) known.add(amount);
  }
  return known;
}
