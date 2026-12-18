import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { conversations, handoffs, handoffReason } from "./schema.ts";
import { nextState } from "./conversation-state.ts";
import { queueOwnerNotification } from "./owner-notifications.ts";

export type HandoffReason = (typeof handoffReason.enumValues)[number];

/** After this many "I did not understand" turns in a row, the chat goes to the owner. */
export const FAILED_ATTEMPTS_LIMIT = 2;

export type HandoffResult = { handoffId: string; alreadyHandedOff: boolean };

/**
 * Hands a chat to the owner: records why, and switches the bot off for this chat.
 * Safe to call twice (the retry of a job, or two triggers at once): the second call
 * returns the open handoff instead of creating another. Call inside withTenant.
 */
export async function handOffConversation(
  tx: Tx,
  conversationId: string,
  reason: HandoffReason,
  note?: string,
): Promise<HandoffResult> {
  const [row] = await tx
    .select({ clientId: conversations.clientId, state: conversations.state })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .for("update");
  if (!row) throw new Error(`conversation not found: ${conversationId}`);

  if (row.state === "handed_off") {
    const [open] = await tx
      .select({ id: handoffs.id })
      .from(handoffs)
      .where(and(eq(handoffs.conversationId, conversationId), eq(handoffs.status, "open")))
      .limit(1);
    if (open) return { handoffId: open.id, alreadyHandedOff: true };
  }

  const [created] = await tx
    .insert(handoffs)
    .values({
      clientId: row.clientId,
      conversationId,
      reason,
      note: note?.slice(0, 500) ?? null,
    })
    .returning({ id: handoffs.id });
  await queueOwnerNotification(tx, {
    clientId: row.clientId,
    kind: "handoff",
    refId: created!.id,
  });
  await tx
    .update(conversations)
    .set({
      state: nextState(row.state, "handoff", { hasItems: false }),
      updatedAt: new Date(),
    })
    .where(eq(conversations.id, conversationId));
  return { handoffId: created!.id, alreadyHandedOff: false };
}

/**
 * The owner gives the chat back to the bot. Closes the open handoffs and clears the
 * failed-attempt counter. Returns false if the chat was not handed off.
 */
export async function resumeConversation(tx: Tx, conversationId: string): Promise<boolean> {
  const [row] = await tx
    .select({ state: conversations.state })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .for("update");
  if (!row || row.state !== "handed_off") return false;

  await tx
    .update(handoffs)
    .set({ status: "resolved", resolvedAt: new Date() })
    .where(and(eq(handoffs.conversationId, conversationId), eq(handoffs.status, "open")));
  await tx
    .update(conversations)
    .set({
      state: nextState(row.state, "resume", { hasItems: false }),
      failedAttempts: 0,
      updatedAt: new Date(),
    })
    .where(eq(conversations.id, conversationId));
  return true;
}

/** Counts one more "could not understand the customer" and returns the new total. */
export async function recordFailedAttempt(tx: Tx, conversationId: string): Promise<number> {
  const [row] = await tx
    .update(conversations)
    .set({ failedAttempts: sql`${conversations.failedAttempts} + 1`, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId))
    .returning({ failedAttempts: conversations.failedAttempts });
  if (!row) throw new Error(`conversation not found: ${conversationId}`);
  return row.failedAttempts;
}

export async function resetFailedAttempts(tx: Tx, conversationId: string): Promise<void> {
  await tx
    .update(conversations)
    .set({ failedAttempts: 0 })
    .where(eq(conversations.id, conversationId));
}
