import { and, desc, eq, sql } from "drizzle-orm";
import type { TenantRef } from "./tenant-lookup.ts";
import type { Tx } from "./tenant.ts";
import { conversations, customers, messages } from "./schema.ts";

export type InboundMessage = {
  waMessageId: string;
  from: string; // customer's WhatsApp id (phone number)
  profileName?: string;
  type: string;
  text?: string;
  sentAt: Date;
  raw: Record<string, unknown>;
};

export type StoredInbound = { messageId: string; conversationId: string };

/**
 * Saves one inbound message inside a tenant transaction: finds or creates the
 * customer and conversation, inserts the message, and bumps last_inbound_at.
 * Returns null when this wa_message_id was already stored (a Meta retry).
 */
export async function storeInboundMessage(
  tx: Tx,
  tenant: TenantRef,
  msg: InboundMessage,
): Promise<StoredInbound | null> {
  const [customer] = await tx
    .insert(customers)
    .values({ clientId: tenant.clientId, waId: msg.from, name: msg.profileName ?? null })
    .onConflictDoUpdate({
      target: [customers.clientId, customers.waId],
      set: { name: sql`coalesce(excluded.name, ${customers.name})` },
    })
    .returning({ id: customers.id });

  let [conversation] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.customerId, customer!.id),
        eq(conversations.phoneNumberId, tenant.phoneNumberId),
      ),
    )
    .orderBy(desc(conversations.createdAt))
    .limit(1);
  if (!conversation) {
    [conversation] = await tx
      .insert(conversations)
      .values({
        clientId: tenant.clientId,
        customerId: customer!.id,
        phoneNumberId: tenant.phoneNumberId,
      })
      .returning({ id: conversations.id });
  }

  const [message] = await tx
    .insert(messages)
    .values({
      clientId: tenant.clientId,
      conversationId: conversation!.id,
      direction: "inbound",
      waMessageId: msg.waMessageId,
      type: msg.type,
      body: msg.text ?? null,
      raw: msg.raw,
    })
    .onConflictDoNothing({ target: messages.waMessageId })
    .returning({ id: messages.id });
  if (!message) return null;

  await tx
    .update(conversations)
    .set({ lastInboundAt: msg.sentAt })
    .where(eq(conversations.id, conversation!.id));

  return { messageId: message.id, conversationId: conversation!.id };
}
