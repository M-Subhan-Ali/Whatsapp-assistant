import { eq } from "drizzle-orm";
import type { Db } from "./client.ts";
import { phoneNumbers } from "./schema.ts";

/** Same shape as core's SecretBox; declared here so the db package stays independent. */
export type SecretBox = {
  encrypt(plain: string, aad: string): string;
  decrypt(blob: string, aad: string): string;
};

/**
 * Encrypts and stores a WhatsApp access token for a phone number. The token is bound
 * to its wa_phone_number_id, so it cannot be copied to another row. Returns false if
 * no such number exists. Uses the plain db: it is an admin/onboarding action.
 */
export async function storePhoneNumberToken(
  db: Db,
  waPhoneNumberId: string,
  token: string,
  box: SecretBox,
): Promise<boolean> {
  const rows = await db
    .update(phoneNumbers)
    .set({ accessTokenEncrypted: box.encrypt(token, waPhoneNumberId) })
    .where(eq(phoneNumbers.waPhoneNumberId, waPhoneNumberId))
    .returning({ id: phoneNumbers.id });
  return rows.length > 0;
}
