import { and, asc, desc, eq, gt, ne } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { conversations, messages } from "./schema.ts";
import type { ConversationState } from "./conversation-state.ts";

/** Customers type in bursts ("biryani", "2", "aur naan"). Wait this long for the burst to end. */
export const INBOUND_DEBOUNCE_SECONDS = 2;

export type PendingMessage = {
  id: string;
  type: string;
  body: string | null;
  /** For a voice note: what it said, once transcribed. */
  transcript: string | null;
  /** The message as WhatsApp sent it. For a voice note this holds the media id. */
  raw: unknown;
  createdAt: Date;
};

export type ClaimResult =
  | { action: "reply"; state: ConversationState; pending: PendingMessage[] }
  | { action: "skip"; reason: "handed_off" | "already_answered" | "superseded" };

/** Customer messages not yet answered: everything after the last real reply. */
async function loadPending(tx: Tx, conversationId: string): Promise<PendingMessage[]> {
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

  return tx
    .select({
      id: messages.id,
      type: messages.type,
      body: messages.body,
      transcript: messages.transcript,
      raw: messages.raw,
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
}

/**
 * Decides whether this job should produce a reply, and for which messages. Every inbound
 * message queues a job, but only one job per burst answers:
 *  - If a newer customer message exists, a later job will answer; this one steps aside.
 *  - If a reply was already queued after this message, it was answered (a retry or duplicate).
 *  - Otherwise it answers ALL messages the customer sent since the last reply, as one turn.
 * The conversation row is locked while the transaction is open. Call inside withTenant.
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

  const pending = await loadPending(tx, conversationId);
  const target = pending.find((m) => m.id === messageId);
  if (!target) return { action: "skip", reason: "already_answered" };
  if (pending.some((m) => m.createdAt > target.createdAt)) {
    return { action: "skip", reason: "superseded" };
  }
  return { action: "reply", state: conversation.state, pending };
}

/**
 * Used right before a reply is queued, after a slow AI turn that ran with no lock held.
 * Locks the chat and returns which messages are still waiting for an answer. If they are not
 * exactly the messages the turn saw, the customer wrote again meanwhile: the reply is stale and
 * must be discarded, because the newer message's job will answer everything together.
 */
export async function lockPendingForCommit(
  tx: Tx,
  conversationId: string,
): Promise<{ state: ConversationState; pendingIds: string[] }> {
  const [conversation] = await tx
    .select({ state: conversations.state })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .for("update");
  if (!conversation) throw new Error(`conversation not found: ${conversationId}`);
  const pending = await loadPending(tx, conversationId);
  return { state: conversation.state, pendingIds: pending.map((m) => m.id) };
}
