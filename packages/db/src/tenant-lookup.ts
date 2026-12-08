import { and, eq } from "drizzle-orm";
import type { Db } from "./client.ts";
import { clients, phoneNumbers } from "./schema.ts";

export type TenantRef = { clientId: string; phoneNumberId: string };

/**
 * Finds the tenant that owns a WhatsApp phone_number_id (from a webhook).
 * Runs on the plain db because the tenant is not known yet; it only returns ids.
 * Paused clients are treated as unknown.
 */
export async function findTenantByWaPhoneNumberId(
  db: Db,
  waPhoneNumberId: string,
): Promise<TenantRef | null> {
  const rows = await db
    .select({ clientId: phoneNumbers.clientId, phoneNumberId: phoneNumbers.id })
    .from(phoneNumbers)
    .innerJoin(clients, eq(clients.id, phoneNumbers.clientId))
    .where(and(eq(phoneNumbers.waPhoneNumberId, waPhoneNumberId), eq(clients.status, "active")))
    .limit(1);
  return rows[0] ?? null;
}
