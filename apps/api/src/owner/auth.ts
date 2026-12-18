import {
  hashSessionToken,
  newSessionToken,
  verifyAgainstNothing,
  verifyPassword,
  type Role,
} from "@app/core";
import {
  clearFailedLogins,
  createSession,
  deleteSession,
  findSession,
  findStaffByEmail,
  recordFailedLogin,
} from "@app/db";
import type { Db } from "@app/db";

/** Who is logged in: enough to scope every query to their business and check what they may do. */
export type Staff = { staffId: string; clientId: string; role: Role; email: string };

export type AuthDeps = {
  db: Db;
  now?: () => Date;
  /** How long a login lasts. Default 7 days. */
  sessionMs?: number;
  /** Wrong passwords in a row before the account locks. Default 5. */
  maxFailures?: number;
  /** How long a locked account stays locked. Default 15 minutes. */
  lockMs?: number;
};

const DEFAULTS = {
  sessionMs: 7 * 24 * 60 * 60_000,
  maxFailures: 5,
  lockMs: 15 * 60_000,
};

export type LoginResult =
  | { ok: true; token: string; expiresAt: Date; staff: Staff }
  | { ok: false; reason: "invalid" | "locked" };

/**
 * Checks an email and password and, if right, starts a session.
 *  - An unknown email and a wrong password look identical to the caller and take the same time,
 *    so the login form cannot be used to find out who has an account.
 *  - Five wrong passwords lock the account for 15 minutes. While it is locked even the right
 *    password is refused, so guessing cannot continue by waiting for the lock to be bypassed.
 */
export async function login(
  deps: AuthDeps,
  input: { email: string; password: string },
): Promise<LoginResult> {
  const now = (deps.now ?? (() => new Date()))();
  const staff = await findStaffByEmail(deps.db, input.email);

  if (!staff || !staff.passwordHash) {
    await verifyAgainstNothing(input.password);
    return { ok: false, reason: "invalid" };
  }

  if (staff.lockedUntil && staff.lockedUntil > now) {
    // Do the same work anyway, so a locked account is not noticeably faster to refuse.
    await verifyPassword(input.password, staff.passwordHash);
    return { ok: false, reason: "locked" };
  }

  if (!(await verifyPassword(input.password, staff.passwordHash))) {
    const result = await recordFailedLogin(deps.db, staff.id, {
      maxFailures: deps.maxFailures ?? DEFAULTS.maxFailures,
      lockMs: deps.lockMs ?? DEFAULTS.lockMs,
      now,
    });
    return { ok: false, reason: result.locked ? "locked" : "invalid" };
  }

  await clearFailedLogins(deps.db, staff.id);
  const { token, hash } = newSessionToken(); // a fresh token every login
  const expiresAt = new Date(now.getTime() + (deps.sessionMs ?? DEFAULTS.sessionMs));
  await createSession(deps.db, {
    clientId: staff.clientId,
    staffUserId: staff.id,
    tokenHash: hash,
    expiresAt,
  });
  return {
    ok: true,
    token,
    expiresAt,
    staff: { staffId: staff.id, clientId: staff.clientId, role: staff.role, email: staff.email },
  };
}

/** The person behind a session cookie, or null (unknown, expired or malformed). */
export async function staffForToken(
  deps: AuthDeps,
  token: string | undefined,
): Promise<Staff | null> {
  if (!token || token.length > 200) return null;
  const now = (deps.now ?? (() => new Date()))();
  const session = await findSession(deps.db, hashSessionToken(token), now);
  if (!session) return null;
  return {
    staffId: session.staffUserId,
    clientId: session.clientId,
    role: session.role,
    email: session.email,
  };
}

export async function logout(deps: AuthDeps, token: string | undefined): Promise<void> {
  if (token) await deleteSession(deps.db, hashSessionToken(token));
}

/**
 * Checks "your current password" for someone who is already logged in (before they change it).
 * It shares the login lockout, so a stolen session cannot be used to guess the password quickly.
 */
export async function checkCurrentPassword(
  deps: AuthDeps,
  input: { email: string; password: string },
): Promise<"ok" | "wrong" | "locked"> {
  const now = (deps.now ?? (() => new Date()))();
  const staff = await findStaffByEmail(deps.db, input.email);
  if (!staff || !staff.passwordHash) {
    await verifyAgainstNothing(input.password);
    return "wrong";
  }
  if (staff.lockedUntil && staff.lockedUntil > now) {
    await verifyPassword(input.password, staff.passwordHash);
    return "locked";
  }
  if (await verifyPassword(input.password, staff.passwordHash)) {
    await clearFailedLogins(deps.db, staff.id);
    return "ok";
  }
  const result = await recordFailedLogin(deps.db, staff.id, {
    maxFailures: deps.maxFailures ?? DEFAULTS.maxFailures,
    lockMs: deps.lockMs ?? DEFAULTS.lockMs,
    now,
  });
  return result.locked ? "locked" : "wrong";
}
