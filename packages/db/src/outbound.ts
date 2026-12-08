import { and, eq } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { conversations, customers, messages, phoneNumbers } from "./schema.ts";

export type InboundContext = {
  messageId: string;
  direction: "inbound" | "outbound";
  type: string;
  body: string | null;
  conversationId: string;
  conversationState: (typeof conversations.$inferSelect)["state"];
  customerWaId: string;
  waPhoneNumberId: string;
};

/** Loads a stored message with what is needed to reply to it. Run inside withTenant. */
export async function getInboundContext(tx: Tx, messageId: string): Promise<InboundContext | null> {
  const [row] = await tx
    .select({
      messageId: messages.id,
      direction: messages.direction,
      type: messages.type,
      body: messages.body,
      conversationId: conversations.id,
      conversationState: conversations.state,
      customerWaId: customers.waId,
      waPhoneNumberId: phoneNumbers.waPhoneNumberId,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .innerJoin(phoneNumbers, eq(phoneNumbers.id, conversations.phoneNumberId))
    .where(eq(messages.id, messageId))
    .limit(1);
  return row ?? null;
}

/** Saves a reply as 'queued'. The send job delivers it and flips the status. */
export async function queueOutboundMessage(
  tx: Tx,
  msg: { clientId: string; conversationId: string; body: string },
): Promise<string> {
  const [row] = await tx
    .insert(messages)
    .values({
      clientId: msg.clientId,
      conversationId: msg.conversationId,
      direction: "outbound",
      type: "text",
      body: msg.body,
      status: "queued",
    })
    .returning({ id: messages.id });
  return row!.id;
}

export type OutboundForSend = {
  messageId: string;
  status: (typeof messages.$inferSelect)["status"];
  body: string | null;
  customerWaId: string;
  waPhoneNumberId: string;
  accessTokenEncrypted: string | null;
  lastInboundAt: Date | null;
};

/**
 * Loads an outbound message and locks its row until the transaction ends, so two
 * send jobs for the same message cannot both send it.
 */
export async function lockOutboundForSend(
  tx: Tx,
  messageId: string,
): Promise<OutboundForSend | null> {
  const [row] = await tx
    .select({
      messageId: messages.id,
      status: messages.status,
      body: messages.body,
      customerWaId: customers.waId,
      waPhoneNumberId: phoneNumbers.waPhoneNumberId,
      accessTokenEncrypted: phoneNumbers.accessTokenEncrypted,
      lastInboundAt: conversations.lastInboundAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .innerJoin(phoneNumbers, eq(phoneNumbers.id, conversations.phoneNumberId))
    .where(and(eq(messages.id, messageId), eq(messages.direction, "outbound")))
    .for("update", { of: messages })
    .limit(1);
  return row ?? null;
}

export async function markOutboundSent(tx: Tx, messageId: string, waMessageId: string) {
  await tx
    .update(messages)
    .set({ status: "sent", waMessageId, error: null })
    .where(eq(messages.id, messageId));
}

export async function markOutboundFailed(tx: Tx, messageId: string, reason: string) {
  await tx
    .update(messages)
    .set({ status: "failed", error: reason })
    .where(eq(messages.id, messageId));
}
