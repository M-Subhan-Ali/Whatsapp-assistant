import { and, asc, desc, eq, gt, ne } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { conversations, messages } from "./schema.ts";
import type { ConversationState } from "./conversation-state.ts";

/** Customers type in bursts ("biryani", "2", "aur naan"). Wait this long for the burst to end. */
export const INBOUND_DEBOUNCE_SECONDS = 2;

export type PendingMessage = { id: string; type: string; body: string | null; createdAt: Date };

export type ClaimResult =
  | { action: "reply"; state: ConversationState; pending: PendingMessage[] }
  | { action: "skip"; reason: "handed_off" | "already_answered" | "superseded" };

/**
 * Decides whether this job should produce a reply, and for which messages. Every inbound
 * message queues a job, but only one job per burst answers:
 *  - If a newer customer message exists, a later job will answer; this one steps aside.
 *  - If a reply was already queued after this message, it was answered (a retry or duplicate).
 *  - Otherwise it answers ALL messages the customer sent since the last reply, as one turn.
 * The conversation row is locked, so two jobs for the same chat cannot both reply.
 * Call inside withTenant, in the same transaction that queues the reply.
 */
export async function claimPendingInbound(
  tx: Tx,
  conversationId: string,
  messageId: string,
): Promise<ClaimResult> {
  const [conversation] = await tx
    .select({ state: conversations.state })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .for("update");
  if (!conversation) throw new Error(`conversation not found: ${conversationId}`);
  if (conversation.state === "handed_off") return { action: "skip", reason: "handed_off" };

  const [lastReply] = await tx
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, "outbound"),
        // A "we will reply soon" notice is not an answer: the question is still waiting.
        ne(messages.type, "notice"),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(1);

  const pending = await tx
    .select({
      id: messages.id,
      type: messages.type,
      body: messages.body,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, "inbound"),
        lastReply ? gt(messages.createdAt, lastReply.createdAt) : undefined,
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.id));

  const target = pending.find((m) => m.id === messageId);
  if (!target) return { action: "skip", reason: "already_answered" };
  if (pending.some((m) => m.createdAt > target.createdAt)) {
    return { action: "skip", reason: "superseded" };
  }
  return { action: "reply", state: conversation.state, pending };
}
