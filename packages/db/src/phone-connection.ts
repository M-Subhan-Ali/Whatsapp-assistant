import { eq, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { phoneNumbers } from "./schema.ts";
import type { Tx } from "./tenant.ts";

/**
 * The state of a business's WhatsApp number while it is being connected through Meta's Embedded
 * Signup. The access token and registration PIN are stored encrypted (the caller encrypts them),
 * and are only handed back by getConnectionSecrets, for retrying a step that failed. Nothing here
 * ever returns them to a page.
 */

export type ConnectionStatus = "pending" | "connected" | "failed";

export type PhoneConnection = {
  id: string;
  waPhoneNumberId: string;
  wabaId: string | null;
  displayNumber: string;
  status: ConnectionStatus;
  detail: string | null;
  hasToken: boolean;
  createdAt: Date;
};

/** This business's numbers and how far each connection got. Call inside withTenant. */
export async function listPhoneConnections(tx: Tx): Promise<PhoneConnection[]> {
  const rows = await tx
    .select({
      id: phoneNumbers.id,
      waPhoneNumberId: phoneNumbers.waPhoneNumberId,
      wabaId: phoneNumbers.wabaId,
      displayNumber: phoneNumbers.displayNumber,
      status: phoneNumbers.connectionStatus,
      detail: phoneNumbers.connectionDetail,
      hasToken: sql<boolean>`${phoneNumbers.accessTokenEncrypted} is not null`,
      createdAt: phoneNumbers.createdAt,
    })
    .from(phoneNumbers)
    .orderBy(phoneNumbers.createdAt, phoneNumbers.id);
  return rows.map((r) => ({ ...r, status: r.status as ConnectionStatus }));
}

/**
 * Which business already uses this WhatsApp number, whatever state it is in. Runs on the plain
 * database because it must look across businesses (to refuse a number somebody else has).
 */
export async function findNumberOwner(db: Db, waPhoneNumberId: string): Promise<string | null> {
  const [row] = await db
    .select({ clientId: phoneNumbers.clientId })
    .from(phoneNumbers)
    .where(eq(phoneNumbers.waPhoneNumberId, waPhoneNumberId))
    .limit(1);
  return row?.clientId ?? null;
}

/**
 * Records that connecting a number has started, with its encrypted token and PIN, as "pending".
 * Connecting the same number again for the same business updates it instead of adding another.
 * Call inside withTenant, after checking nobody else owns the number.
 */
export async function saveConnectionStart(
  tx: Tx,
  input: {
    clientId: string;
    waPhoneNumberId: string;
    wabaId: string;
    displayNumber: string;
    tokenEncrypted: string;
    pinEncrypted: string;
  },
): Promise<string> {
  const [row] = await tx
    .insert(phoneNumbers)
    .values({
      clientId: input.clientId,
      waPhoneNumberId: input.waPhoneNumberId,
      wabaId: input.wabaId,
      displayNumber: input.displayNumber,
      accessTokenEncrypted: input.tokenEncrypted,
      registrationPinEncrypted: input.pinEncrypted,
      connectionStatus: "pending",
      connectionDetail: null,
    })
    .onConflictDoUpdate({
      target: phoneNumbers.waPhoneNumberId,
      set: {
        wabaId: input.wabaId,
        displayNumber: input.displayNumber,
        accessTokenEncrypted: input.tokenEncrypted,
        registrationPinEncrypted: input.pinEncrypted,
        connectionStatus: "pending",
        connectionDetail: null,
      },
    })
    .returning({ id: phoneNumbers.id });
  return row!.id;
}

export async function setConnectionStatus(
  tx: Tx,
  id: string,
  status: ConnectionStatus,
  detail: string | null = null,
): Promise<void> {
  await tx
    .update(phoneNumbers)
    .set({ connectionStatus: status, connectionDetail: detail?.slice(0, 300) ?? null })
    .where(eq(phoneNumbers.id, id));
}

export type ConnectionSecrets = {
  id: string;
  waPhoneNumberId: string;
  wabaId: string | null;
  tokenEncrypted: string | null;
  pinEncrypted: string | null;
  status: ConnectionStatus;
};

/** What is needed to retry a connection without a new one-time code. Never sent to a page. */
export async function getConnectionSecrets(tx: Tx, id: string): Promise<ConnectionSecrets | null> {
  const [row] = await tx
    .select({
      id: phoneNumbers.id,
      waPhoneNumberId: phoneNumbers.waPhoneNumberId,
      wabaId: phoneNumbers.wabaId,
      tokenEncrypted: phoneNumbers.accessTokenEncrypted,
      pinEncrypted: phoneNumbers.registrationPinEncrypted,
      status: phoneNumbers.connectionStatus,
    })
    .from(phoneNumbers)
    .where(eq(phoneNumbers.id, id));
  return row ? { ...row, status: row.status as ConnectionStatus } : null;
}
