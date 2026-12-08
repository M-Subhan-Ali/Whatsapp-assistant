import { eq } from "drizzle-orm";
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

export async function storeOutboundMessage(
  tx: Tx,
  msg: { clientId: string; conversationId: string; waMessageId: string; body: string },
): Promise<string> {
  const [row] = await tx
    .insert(messages)
    .values({
      clientId: msg.clientId,
      conversationId: msg.conversationId,
      direction: "outbound",
      waMessageId: msg.waMessageId,
      type: "text",
      body: msg.body,
      status: "sent",
    })
    .returning({ id: messages.id });
  return row!.id;
}
