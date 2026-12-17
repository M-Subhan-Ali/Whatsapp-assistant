import { and, desc, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { clients, conversations, messages } from "./schema.ts";
import type { ConversationState } from "./conversation-state.ts";

export type SnapshotMessage = {
  direction: "inbound" | "outbound";
  body: string;
  /** True when the customer said this in a voice note, so the words are a transcript. */
  viaVoice: boolean;
  createdAt: Date;
};

export type ConversationSnapshot = {
  state: ConversationState;
  orderDraft: unknown;
  /** Oldest first. Holding notices ("we will reply soon") are left out. */
  history: SnapshotMessage[];
};

/** What the AI needs to know about a conversation right now. Call inside withTenant. */
export async function getConversationSnapshot(
  tx: Tx,
  conversationId: string,
  historyLimit = 20,
): Promise<ConversationSnapshot> {
  const [conversation] = await tx
    .select({ state: conversations.state, orderDraft: conversations.orderDraft })
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  if (!conversation) throw new Error(`conversation not found: ${conversationId}`);

  // What was said: the typed text, or for a voice note what it was transcribed as.
  const said = sql<string | null>`coalesce(nullif(${messages.body}, ''), ${messages.transcript})`;
  const recent = await tx
    .select({
      direction: messages.direction,
      said,
      typed: messages.body,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        isNotNull(said),
        ne(messages.type, "notice"),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(historyLimit);

  return {
    state: conversation.state,
    orderDraft: conversation.orderDraft,
    history: recent.reverse().map((m) => ({
      direction: m.direction,
      body: m.said!,
      viaVoice: !m.typed && m.direction === "inbound",
      createdAt: m.createdAt,
    })),
  };
}

/** The client's own row: name, timezone, currency, settings and its daily AI budget. */
export async function getClientProfile(tx: Tx, clientId: string) {
  const [client] = await tx.select().from(clients).where(eq(clients.id, clientId));
  if (!client) throw new Error(`client not found: ${clientId}`);
  return client;
}
