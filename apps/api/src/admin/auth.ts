import { hashSessionToken, newSessionToken, verifyAgainstNothing, verifyPassword } from "@app/core";
import {
  clearFailedAdminLogins,
  createAdminSession,
  deleteAdminSession,
  findAdminByEmail,
  findAdminSession,
  recordFailedAdminLogin,
} from "@app/db";
import type { Db } from "@app/db";

/** Who is logged in as a platform admin. An admin belongs to no business. */
export type Admin = { adminId: string; email: string };

export type AdminAuthDeps = {
  db: Db;
  now?: () => Date;
  /** How long a login lasts. Default 12 hours: admins can see every business's totals. */
  sessionMs?: number;
  /** Wrong passwords in a row before the account locks. Default 5. */
  maxFailures?: number;
  /** How long a locked account stays locked. Default 15 minutes. */
  lockMs?: number;
};

const DEFAULTS = { sessionMs: 12 * 60 * 60_000, maxFailures: 5, lockMs: 15 * 60_000 };

export type AdminLoginResult =
  | { ok: true; token: string; expiresAt: Date; admin: Admin }
  | { ok: false; reason: "invalid" | "locked" };

/**
 * Checks an email and password and, if right, starts a session. Same care as the business login:
 * an unknown email and a wrong password look and take the same, and five wrong passwords lock the
 * account for a while, during which even the right password is refused.
 */
export async function adminLogin(
  deps: AdminAuthDeps,
  input: { email: string; password: string },
): Promise<AdminLoginResult> {
  const now = (deps.now ?? (() => new Date()))();
  const admin = await findAdminByEmail(deps.db, input.email);

  if (!admin || !admin.passwordHash) {
    await verifyAgainstNothing(input.password);
    return { ok: false, reason: "invalid" };
  }
  if (admin.lockedUntil && admin.lockedUntil > now) {
    await verifyPassword(input.password, admin.passwordHash);
    return { ok: false, reason: "locked" };
  }
  if (!(await verifyPassword(input.password, admin.passwordHash))) {
    const result = await recordFailedAdminLogin(deps.db, admin.id, {
      maxFailures: deps.maxFailures ?? DEFAULTS.maxFailures,
      lockMs: deps.lockMs ?? DEFAULTS.lockMs,
      now,
    });
    return { ok: false, reason: result.locked ? "locked" : "invalid" };
  }

  await clearFailedAdminLogins(deps.db, admin.id);
  const { token, hash } = newSessionToken();
  const expiresAt = new Date(now.getTime() + (deps.sessionMs ?? DEFAULTS.sessionMs));
  await createAdminSession(deps.db, { adminUserId: admin.id, tokenHash: hash, expiresAt });
  return { ok: true, token, expiresAt, admin: { adminId: admin.id, email: admin.email } };
}

/** The admin behind a session cookie, or null (unknown, expired or malformed). */
export async function adminForToken(
  deps: AdminAuthDeps,
  token: string | undefined,
): Promise<Admin | null> {
  if (!token || token.length > 200) return null;
  const now = (deps.now ?? (() => new Date()))();
  return findAdminSession(deps.db, hashSessionToken(token), now);
}

export async function adminLogout(deps: AdminAuthDeps, token: string | undefined): Promise<void> {
  if (token) await deleteAdminSession(deps.db, hashSessionToken(token));
}
