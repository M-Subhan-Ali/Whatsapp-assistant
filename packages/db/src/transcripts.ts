import { eq } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { conversations, messages, phoneNumbers } from "./schema.ts";

/**
 * Saves what a voice note said. Only the words are kept: the recording itself is never stored.
 * Call inside withTenant.
 */
export async function saveTranscript(tx: Tx, messageId: string, transcript: string): Promise<void> {
  await tx.update(messages).set({ transcript }).where(eq(messages.id, messageId));
}

/**
 * The WhatsApp number a conversation runs on, with its stored (encrypted) access token.
 * Downloading a customer's voice note needs the same token as sending a reply does.
 */
export async function getConversationNumber(
  tx: Tx,
  conversationId: string,
): Promise<{ waPhoneNumberId: string; accessTokenEncrypted: string | null } | null> {
  const [row] = await tx
    .select({
      waPhoneNumberId: phoneNumbers.waPhoneNumberId,
      accessTokenEncrypted: phoneNumbers.accessTokenEncrypted,
    })
    .from(conversations)
    .innerJoin(phoneNumbers, eq(phoneNumbers.id, conversations.phoneNumberId))
    .where(eq(conversations.id, conversationId));
  return row ?? null;
}
