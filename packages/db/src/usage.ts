import { and, eq, gte, ne, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { startOfLocalDay } from "./local-day.ts";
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
  const [row] = await tx
    .select({ total: sql<string | null>`sum(${usageEvents.costMicros})` })
    .from(usageEvents)
    .where(
      and(
        eq(usageEvents.clientId, clientId),
        gte(usageEvents.createdAt, startOfLocalDay(now, timeZone)),
        // The daily ceiling guards AI and speech spend. WhatsApp's own message fees are
        // reported separately, so a burst of billable template messages cannot pause the assistant.
        ne(usageEvents.kind, "wa_message"),
      ),
    );
  return Number(row?.total ?? 0);
}

export type SpeechUsage = {
  clientId: string;
  conversationId: string;
  /** Length of the recording. Billing is by the second, so it is stored rounded up. */
  seconds: number;
  /** Cost in millionths of a USD. */
  costMicros: number;
  /** Which speech service did the work. */
  provider: string;
};

/**
 * Records the speech-to-text work done for a voice note. It counts toward the client's daily
 * cost ceiling like AI usage does. Call inside withTenant, in the same transaction that saves
 * the result, so a retried job never records the same recording twice.
 */
export async function recordSpeechUsage(tx: Tx, usage: SpeechUsage): Promise<void> {
  await tx.insert(usageEvents).values({
    clientId: usage.clientId,
    conversationId: usage.conversationId,
    kind: "speech_seconds",
    quantity: Math.ceil(usage.seconds),
    costMicros: usage.costMicros,
    metadata: { provider: usage.provider, seconds: usage.seconds },
  });
}
