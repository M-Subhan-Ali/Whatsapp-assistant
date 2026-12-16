import { and, eq, gte, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { usageEvents } from "./schema.ts";

export type LlmUsage = {
  clientId: string;
  conversationId: string;
  inputTokens: number;
  outputTokens: number;
  /** Cost of the input and output tokens, in millionths of a USD. */
  inputMicros: number;
  outputMicros: number;
};

/** Records what one AI turn used, as two events (input and output tokens). Call inside withTenant. */
export async function recordLlmUsage(tx: Tx, usage: LlmUsage): Promise<void> {
  await tx.insert(usageEvents).values([
    {
      clientId: usage.clientId,
      conversationId: usage.conversationId,
      kind: "llm_input_tokens",
      quantity: usage.inputTokens,
      costMicros: usage.inputMicros,
    },
    {
      clientId: usage.clientId,
      conversationId: usage.conversationId,
      kind: "llm_output_tokens",
      quantity: usage.outputTokens,
      costMicros: usage.outputMicros,
    },
  ]);
}

/**
 * What a client has spent so far today, in millionths of a USD. "Today" starts at midnight in
 * the business's own timezone, so the ceiling resets when the owner's day does.
 */
export async function getSpendTodayMicros(
  tx: Tx,
  clientId: string,
  timeZone: string,
  now: Date,
): Promise<number> {
  const startOfDay = sql`(date_trunc('day', ${now.toISOString()}::timestamptz at time zone ${timeZone}) at time zone ${timeZone})`;
  const [row] = await tx
    .select({ total: sql<string | null>`sum(${usageEvents.costMicros})` })
    .from(usageEvents)
    .where(and(eq(usageEvents.clientId, clientId), gte(usageEvents.createdAt, startOfDay)));
  return Number(row?.total ?? 0);
}
