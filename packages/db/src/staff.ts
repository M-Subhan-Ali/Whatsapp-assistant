import { randomUUID } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { staffSessions, staffUsers } from "./schema.ts";

/**
 * Staff accounts and login sessions. These run on the plain `db`, not inside withTenant, because
 * they happen BEFORE we know whose business a request belongs to (logging in finds the person by
 * email; a session cookie finds the person by token). After that, every dashboard query runs
 * inside withTenant for the business that person belongs to.
 *
 * Passwords are hashed by the caller. This module only stores and fetches the hash.
 */

export type StaffRecord = {
  id: string;
  clientId: string;
  email: string;
  role: "owner" | "staff";
  passwordHash: string | null;
  failedLogins: number;
  lockedUntil: Date | null;
};

const columns = {
  id: staffUsers.id,
  clientId: staffUsers.clientId,
  email: staffUsers.email,
  role: staffUsers.role,
  passwordHash: staffUsers.passwordHash,
  failedLogins: staffUsers.failedLogins,
  lockedUntil: staffUsers.lockedUntil,
};

/** Finds a login by email, ignoring case. */
export async function findStaffByEmail(db: Db, email: string): Promise<StaffRecord | null> {
  const [row] = await db
    .select(columns)
    .from(staffUsers)
    .where(sql`lower(${staffUsers.email}) = lower(${email.trim()})`)
    .limit(1);
  return row ?? null;
}

/** Creates a login. The email must not be used by anyone, in any business. */
export async function createStaffUser(
  db: Db,
  input: { clientId: string; email: string; role: "owner" | "staff"; passwordHash: string },
): Promise<{ id: string }> {
  const [row] = await db
    .insert(staffUsers)
    .values({
      clientId: input.clientId,
      authUserId: randomUUID(),
      email: input.email.trim(),
      role: input.role,
      passwordHash: input.passwordHash,
    })
    .returning({ id: staffUsers.id });
  return row!;
}

/**
 * Counts a wrong password and, at the limit, locks the account for a while. One statement, so
 * two guesses arriving together cannot both slip under the limit.
 */
export async function recordFailedLogin(
  db: Db,
  staffId: string,
  opts: { maxFailures: number; lockMs: number; now: Date },
): Promise<{ locked: boolean; lockedUntil: Date | null }> {
  const until = new Date(opts.now.getTime() + opts.lockMs);
  const [row] = await db
    .update(staffUsers)
    .set({
      failedLogins: sql`${staffUsers.failedLogins} + 1`,
      lockedUntil: sql`case when ${staffUsers.failedLogins} + 1 >= ${opts.maxFailures} then ${until.toISOString()}::timestamptz else ${staffUsers.lockedUntil} end`,
    })
    .where(eq(staffUsers.id, staffId))
    .returning({ failedLogins: staffUsers.failedLogins, lockedUntil: staffUsers.lockedUntil });
  const lockedUntil = row?.lockedUntil ?? null;
  return { locked: !!lockedUntil && lockedUntil > opts.now, lockedUntil };
}

/** A correct password: forget earlier wrong guesses and any lock. */
export async function clearFailedLogins(db: Db, staffId: string): Promise<void> {
  await db
    .update(staffUsers)
    .set({ failedLogins: 0, lockedUntil: null })
    .where(eq(staffUsers.id, staffId));
}

export async function createSession(
  db: Db,
  input: { clientId: string; staffUserId: string; tokenHash: string; expiresAt: Date },
): Promise<void> {
  await db.insert(staffSessions).values(input);
}

export type SessionRecord = {
  staffUserId: string;
  clientId: string;
  email: string;
  role: "owner" | "staff";
  expiresAt: Date;
};

/** The person behind a session cookie, or null if the session is unknown or has expired. */
export async function findSession(
  db: Db,
  tokenHash: string,
  now: Date,
): Promise<SessionRecord | null> {
  const [row] = await db
    .select({
      staffUserId: staffUsers.id,
      clientId: staffUsers.clientId,
      email: staffUsers.email,
      role: staffUsers.role,
      expiresAt: staffSessions.expiresAt,
    })
    .from(staffSessions)
    .innerJoin(staffUsers, eq(staffUsers.id, staffSessions.staffUserId))
    .where(and(eq(staffSessions.tokenHash, tokenHash), gt(staffSessions.expiresAt, now)))
    .limit(1);
  return row ?? null;
}

export async function deleteSession(db: Db, tokenHash: string): Promise<void> {
  await db.delete(staffSessions).where(eq(staffSessions.tokenHash, tokenHash));
}

/** Logs a person out everywhere, e.g. after a password change. */
export async function deleteSessionsForStaff(db: Db, staffUserId: string): Promise<void> {
  await db.delete(staffSessions).where(eq(staffSessions.staffUserId, staffUserId));
}

/** Housekeeping: removes sessions that have run out. Returns how many were removed. */
export async function deleteExpiredSessions(db: Db, now: Date): Promise<number> {
  const rows = await db
    .delete(staffSessions)
    .where(lt(staffSessions.expiresAt, now))
    .returning({ id: staffSessions.id });
  return rows.length;
}
