import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { clients, staffSessions, staffUsers } from "./schema.ts";

/**
 * The owner's changes to their own business settings and team. Everything runs inside
 * withTenant, so a business can only ever touch its own rows.
 */

// ---------------------------------------------------------------- business

export async function updateBusiness(
  tx: Tx,
  clientId: string,
  input: { name: string; timezone: string; defaultLanguage: string },
): Promise<void> {
  await tx
    .update(clients)
    .set({
      name: input.name,
      timezone: input.timezone,
      defaultLanguage: input.defaultLanguage,
      updatedAt: sql`now()`,
    })
    .where(eq(clients.id, clientId));
}

/** Stores the alert preferences under `settings.alerts`, leaving every other setting alone. */
export async function saveAlertPreferences(
  tx: Tx,
  clientId: string,
  prefs: { newOrders: boolean; handoffs: boolean; dailySummary: boolean; phone: string | null },
): Promise<void> {
  await tx
    .update(clients)
    .set({
      settings: sql`${clients.settings} || jsonb_build_object('alerts', ${JSON.stringify(prefs)}::jsonb)`,
      updatedAt: sql`now()`,
    })
    .where(eq(clients.id, clientId));
}

// ---------------------------------------------------------------- staff

export type StaffMember = {
  id: string;
  email: string;
  role: "owner" | "staff";
  createdAt: Date;
  lockedUntil: Date | null;
};

/** Owners first, then staff, each by email. */
export async function listStaff(tx: Tx): Promise<StaffMember[]> {
  return tx
    .select({
      id: staffUsers.id,
      email: staffUsers.email,
      role: staffUsers.role,
      createdAt: staffUsers.createdAt,
      lockedUntil: staffUsers.lockedUntil,
    })
    .from(staffUsers)
    .orderBy(sql`${staffUsers.role} = 'owner' desc`, asc(staffUsers.email));
}

export type AddStaffResult = { ok: true; id: string } | { ok: false; error: "email_taken" };

/**
 * Adds a login. The email must be unused in every business, so a clash is reported without saying
 * which business has it. Done as one statement with ON CONFLICT so a clash cannot abort the
 * surrounding transaction.
 */
export async function addStaff(
  tx: Tx,
  clientId: string,
  input: { email: string; role: "owner" | "staff"; passwordHash: string },
): Promise<AddStaffResult> {
  const rows = await tx
    .insert(staffUsers)
    .values({
      clientId,
      authUserId: crypto.randomUUID(),
      email: input.email.trim(),
      role: input.role,
      passwordHash: input.passwordHash,
    })
    .onConflictDoNothing()
    .returning({ id: staffUsers.id });
  return rows[0] ? { ok: true, id: rows[0].id } : { ok: false, error: "email_taken" };
}

/**
 * Locks every owner row for the rest of the transaction and returns their ids. Two owners
 * demoting or removing each other at the same moment queue up here instead of both succeeding.
 */
async function lockOwners(tx: Tx): Promise<string[]> {
  const owners = await tx
    .select({ id: staffUsers.id })
    .from(staffUsers)
    .where(eq(staffUsers.role, "owner"))
    .orderBy(asc(staffUsers.id))
    .for("update");
  return owners.map((o) => o.id);
}

export type ChangeStaffResult =
  { ok: true } | { ok: false; error: "not_found" | "is_self" | "last_owner" };

export async function changeStaffRole(
  tx: Tx,
  input: { id: string; role: "owner" | "staff"; actingStaffId: string },
): Promise<ChangeStaffResult> {
  if (input.id === input.actingStaffId) return { ok: false, error: "is_self" };
  const owners = await lockOwners(tx);
  const [target] = await tx
    .select({ id: staffUsers.id, role: staffUsers.role })
    .from(staffUsers)
    .where(eq(staffUsers.id, input.id));
  if (!target) return { ok: false, error: "not_found" };
  if (target.role === "owner" && input.role === "staff" && owners.length <= 1) {
    return { ok: false, error: "last_owner" };
  }
  await tx.update(staffUsers).set({ role: input.role }).where(eq(staffUsers.id, input.id));
  return { ok: true };
}

/** Removes a login. Their sessions go with them, so they are logged out at once. */
export async function removeStaff(
  tx: Tx,
  input: { id: string; actingStaffId: string },
): Promise<ChangeStaffResult> {
  if (input.id === input.actingStaffId) return { ok: false, error: "is_self" };
  const owners = await lockOwners(tx);
  const [target] = await tx
    .select({ id: staffUsers.id, role: staffUsers.role })
    .from(staffUsers)
    .where(eq(staffUsers.id, input.id));
  if (!target) return { ok: false, error: "not_found" };
  if (target.role === "owner" && owners.length <= 1) return { ok: false, error: "last_owner" };
  await tx.delete(staffUsers).where(eq(staffUsers.id, input.id));
  return { ok: true };
}

/**
 * Sets a new password. This also clears any lockout and logs the person out everywhere, except
 * the session in `keepSessionHash` (the one the person is using when they change their own).
 */
export async function setStaffPassword(
  tx: Tx,
  input: { id: string; passwordHash: string; keepSessionHash?: string },
): Promise<{ ok: boolean }> {
  const rows = await tx
    .update(staffUsers)
    .set({ passwordHash: input.passwordHash, failedLogins: 0, lockedUntil: null })
    .where(eq(staffUsers.id, input.id))
    .returning({ id: staffUsers.id });
  if (rows.length === 0) return { ok: false };
  await tx
    .delete(staffSessions)
    .where(
      and(
        eq(staffSessions.staffUserId, input.id),
        input.keepSessionHash ? ne(staffSessions.tokenHash, input.keepSessionHash) : undefined,
      ),
    );
  return { ok: true };
}

/** The stored password hash for one login, for checking "your current password". */
export async function getStaffPasswordHash(tx: Tx, id: string): Promise<string | null> {
  const [row] = await tx
    .select({ hash: staffUsers.passwordHash })
    .from(staffUsers)
    .where(eq(staffUsers.id, id));
  return row?.hash ?? null;
}
