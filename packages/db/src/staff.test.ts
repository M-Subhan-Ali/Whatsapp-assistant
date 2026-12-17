import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, staffSessions, staffUsers } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import {
  clearFailedLogins,
  createSession,
  createStaffUser,
  deleteExpiredSessions,
  deleteSession,
  deleteSessionsForStaff,
  findSession,
  findStaffByEmail,
  recordFailedLogin,
} from "./staff.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let a: string;
let b: string;
const now = new Date("2026-12-09T10:00:00Z");
const minutes = (n: number) => new Date(now.getTime() + n * 60_000);

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "StaffA", slug: `staff-a-${run}`, businessType: "test" },
      { name: "StaffB", slug: `staff-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, a));
  await db.delete(clients).where(eq(clients.id, b));
  await sql.end();
});

const email = (n: string) => `${n}-${run}@example.com`;

test("a login is found by email, ignoring case and spaces around it", async () => {
  const { id } = await createStaffUser(db, {
    clientId: a,
    email: email("Owner"),
    role: "owner",
    passwordHash: "hash-1",
  });
  const found = await findStaffByEmail(db, `  ${email("OWNER").toUpperCase()}  `);
  assert.equal(found?.id, id);
  assert.equal(found?.clientId, a);
  assert.equal(found?.role, "owner");
  assert.equal(found?.passwordHash, "hash-1");
  assert.equal(await findStaffByEmail(db, email("nobody")), null);
});

test("an email can only be used once, in any business and in any case", async () => {
  await assert.rejects(
    createStaffUser(db, { clientId: b, email: email("OWNER"), role: "staff", passwordHash: "x" }),
  );
});

test("wrong passwords count up and lock the account at the limit", async () => {
  const { id } = await createStaffUser(db, {
    clientId: a,
    email: email("locky"),
    role: "staff",
    passwordHash: "h",
  });
  const opts = { maxFailures: 3, lockMs: 15 * 60_000, now };

  assert.equal((await recordFailedLogin(db, id, opts)).locked, false);
  assert.equal((await recordFailedLogin(db, id, opts)).locked, false);
  const third = await recordFailedLogin(db, id, opts);
  assert.equal(third.locked, true);
  assert.deepEqual(third.lockedUntil, minutes(15));

  const stored = await findStaffByEmail(db, email("locky"));
  assert.equal(stored!.failedLogins, 3);
  assert.deepEqual(stored!.lockedUntil, minutes(15));
});

test("a correct password clears the count and the lock", async () => {
  const staff = (await findStaffByEmail(db, email("locky")))!;
  await clearFailedLogins(db, staff.id);
  const after = (await findStaffByEmail(db, email("locky")))!;
  assert.equal(after.failedLogins, 0);
  assert.equal(after.lockedUntil, null);
});

test("simultaneous wrong guesses cannot slip under the limit", async () => {
  const { id } = await createStaffUser(db, {
    clientId: a,
    email: email("race"),
    role: "staff",
    passwordHash: "h",
  });
  await Promise.all(
    Array.from({ length: 5 }, () =>
      recordFailedLogin(db, id, { maxFailures: 5, lockMs: 60_000, now }),
    ),
  );
  const stored = (await findStaffByEmail(db, email("race")))!;
  assert.equal(stored.failedLogins, 5);
  assert.ok(stored.lockedUntil);
});

test("a session finds its person until it expires", async () => {
  const staff = (await findStaffByEmail(db, email("owner")))!;
  await createSession(db, {
    clientId: a,
    staffUserId: staff.id,
    tokenHash: `tok-${run}-1`,
    expiresAt: minutes(60),
  });

  const found = await findSession(db, `tok-${run}-1`, now);
  assert.equal(found?.staffUserId, staff.id);
  assert.equal(found?.clientId, a);
  assert.equal(found?.role, "owner");
  assert.equal(found?.email, email("Owner"));

  assert.equal(await findSession(db, `tok-${run}-1`, minutes(61)), null); // expired
  assert.equal(await findSession(db, "unknown-token", now), null);
});

test("logging out removes the session", async () => {
  await deleteSession(db, `tok-${run}-1`);
  assert.equal(await findSession(db, `tok-${run}-1`, now), null);
});

test("logging out everywhere removes all of a person's sessions", async () => {
  const staff = (await findStaffByEmail(db, email("owner")))!;
  for (const n of [2, 3]) {
    await createSession(db, {
      clientId: a,
      staffUserId: staff.id,
      tokenHash: `tok-${run}-${n}`,
      expiresAt: minutes(60),
    });
  }
  await deleteSessionsForStaff(db, staff.id);
  assert.equal(await findSession(db, `tok-${run}-2`, now), null);
  assert.equal(await findSession(db, `tok-${run}-3`, now), null);
});

test("housekeeping removes only expired sessions", async () => {
  const staff = (await findStaffByEmail(db, email("owner")))!;
  await createSession(db, {
    clientId: a,
    staffUserId: staff.id,
    tokenHash: `old-${run}`,
    expiresAt: minutes(-5),
  });
  await createSession(db, {
    clientId: a,
    staffUserId: staff.id,
    tokenHash: `new-${run}`,
    expiresAt: minutes(5),
  });
  assert.ok((await deleteExpiredSessions(db, now)) >= 1);
  assert.equal(await findSession(db, `new-${run}`, now).then((s) => s?.staffUserId), staff.id);
  const left = await db
    .select()
    .from(staffSessions)
    .where(eq(staffSessions.tokenHash, `old-${run}`));
  assert.equal(left.length, 0);
});

test("deleting a person deletes their sessions", async () => {
  const { id } = await createStaffUser(db, {
    clientId: a,
    email: email("leaver"),
    role: "staff",
    passwordHash: "h",
  });
  await createSession(db, {
    clientId: a,
    staffUserId: id,
    tokenHash: `leave-${run}`,
    expiresAt: minutes(60),
  });
  await db.delete(staffUsers).where(eq(staffUsers.id, id));
  assert.equal(await findSession(db, `leave-${run}`, now), null);
});

test("one business cannot see another's sessions or staff through row-level security", async () => {
  const other = await createStaffUser(db, {
    clientId: b,
    email: email("other"),
    role: "owner",
    passwordHash: "h",
  });
  await createSession(db, {
    clientId: b,
    staffUserId: other.id,
    tokenHash: `b-${run}`,
    expiresAt: minutes(60),
  });

  const seenByA = await withTenant(db, a, async (tx) => ({
    sessions: await tx.select().from(staffSessions),
    staff: await tx.select().from(staffUsers),
  }));
  assert.ok(seenByA.sessions.every((s) => s.clientId === a));
  assert.ok(seenByA.staff.every((s) => s.clientId === a));
  assert.ok(!seenByA.staff.some((s) => s.id === other.id));

  await assert.rejects(
    withTenant(db, a, (tx) =>
      tx.insert(staffSessions).values({
        clientId: b,
        staffUserId: other.id,
        tokenHash: `sneaky-${run}`,
        expiresAt: minutes(5),
      }),
    ),
  );
});
