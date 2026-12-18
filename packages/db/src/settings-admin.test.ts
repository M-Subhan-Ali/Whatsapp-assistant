import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, staffSessions, staffUsers } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { createSession, createStaffUser, findStaffByEmail } from "./staff.ts";
import { getClientProfile } from "./conversation-snapshot.ts";
import {
  addStaff,
  changeStaffRole,
  getStaffPasswordHash,
  listStaff,
  removeStaff,
  saveAlertPreferences,
  setStaffPassword,
  updateBusiness,
} from "./settings-admin.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let a: string;
let b: string;
let ownerA: string;
let ownerA2: string;
let staffA: string;
const email = (n: string) => `${n}-${run}@example.com`;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "SetA", slug: `set-a-${run}`, businessType: "test", settings: { keep: "me" } },
      { name: "SetB", slug: `set-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  ownerA = (
    await createStaffUser(db, {
      clientId: a,
      email: email("o1"),
      role: "owner",
      passwordHash: "h1",
    })
  ).id;
  ownerA2 = (
    await createStaffUser(db, {
      clientId: a,
      email: email("o2"),
      role: "owner",
      passwordHash: "h2",
    })
  ).id;
  staffA = (
    await createStaffUser(db, {
      clientId: a,
      email: email("s1"),
      role: "staff",
      passwordHash: "h3",
    })
  ).id;
  await createStaffUser(db, { clientId: b, email: email("b1"), role: "owner", passwordHash: "hb" });
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, a));
  await db.delete(clients).where(eq(clients.id, b));
  await sql.end();
});

const tenant = <T>(clientId: string, fn: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(db, clientId, fn);

test("business details can be changed, and currency and the AI budget cannot be touched here", async () => {
  await tenant(a, (tx) =>
    updateBusiness(tx, a, { name: "New Name", timezone: "Asia/Dubai", defaultLanguage: "en" }),
  );
  const c = await tenant(a, (tx) => getClientProfile(tx, a));
  assert.equal(c.name, "New Name");
  assert.equal(c.timezone, "Asia/Dubai");
  assert.equal(c.defaultLanguage, "en");
  assert.equal(c.currency, "PKR");
  assert.equal(c.slug, `set-a-${run}`);
});

test("alert preferences are stored without losing other settings", async () => {
  const prefs = { newOrders: true, handoffs: false, dailySummary: true, phone: "+923001234567" };
  await tenant(a, (tx) => saveAlertPreferences(tx, a, prefs));
  const first = await tenant(a, (tx) => getClientProfile(tx, a));
  assert.deepEqual(first.settings, { keep: "me", alerts: prefs });

  await tenant(a, (tx) => saveAlertPreferences(tx, a, { ...prefs, phone: null, newOrders: false }));
  const second = await tenant(a, (tx) => getClientProfile(tx, a));
  assert.deepEqual(second.settings, {
    keep: "me",
    alerts: { ...prefs, phone: null, newOrders: false },
  });
});

test("the team list shows owners first, then staff", async () => {
  const list = await tenant(a, (tx) => listStaff(tx));
  assert.deepEqual(
    list.map((s) => s.role),
    ["owner", "owner", "staff"],
  );
  assert.ok(!list.some((s) => s.email === email("b1"))); // the other business is not shown
  assert.ok(list.every((s) => !("passwordHash" in s))); // never expose hashes
});

test("a new login is added, and a taken email is refused whichever business holds it", async () => {
  const added = await tenant(a, (tx) =>
    addStaff(tx, a, { email: "  New@Example.com ", role: "staff", passwordHash: "hx" }),
  );
  assert.ok(added.ok);
  assert.equal((await findStaffByEmail(db, "new@example.com"))?.clientId, a);

  // Same email in another case, in this business...
  assert.deepEqual(
    await tenant(a, (tx) =>
      addStaff(tx, a, { email: "NEW@example.com", role: "staff", passwordHash: "h" }),
    ),
    { ok: false, error: "email_taken" },
  );
  // ...and an email that belongs to a different business entirely.
  assert.deepEqual(
    await tenant(a, (tx) =>
      addStaff(tx, a, { email: email("b1"), role: "staff", passwordHash: "h" }),
    ),
    { ok: false, error: "email_taken" },
  );
  // The failed attempt did not break later work in the same kind of transaction.
  assert.ok((await tenant(a, (tx) => listStaff(tx))).length >= 4);
});

test("a login can be promoted and demoted, but never by or for themselves", async () => {
  assert.deepEqual(
    await tenant(a, (tx) =>
      changeStaffRole(tx, { id: staffA, role: "owner", actingStaffId: ownerA }),
    ),
    { ok: true },
  );
  assert.equal((await findStaffByEmail(db, email("s1")))?.role, "owner");
  assert.deepEqual(
    await tenant(a, (tx) =>
      changeStaffRole(tx, { id: staffA, role: "staff", actingStaffId: ownerA }),
    ),
    { ok: true },
  );
  assert.deepEqual(
    await tenant(a, (tx) =>
      changeStaffRole(tx, { id: ownerA, role: "staff", actingStaffId: ownerA }),
    ),
    { ok: false, error: "is_self" },
  );
  assert.deepEqual(
    await tenant(a, (tx) =>
      changeStaffRole(tx, {
        id: "00000000-0000-4000-8000-000000000000",
        role: "staff",
        actingStaffId: ownerA,
      }),
    ),
    { ok: false, error: "not_found" },
  );
});

test("a business can never be left without an owner, even if two owners act at once", async () => {
  // Two owners (ownerA, ownerA2) try to demote each other at the same moment.
  const results = await Promise.all([
    tenant(a, (tx) => changeStaffRole(tx, { id: ownerA2, role: "staff", actingStaffId: ownerA })),
    tenant(a, (tx) => changeStaffRole(tx, { id: ownerA, role: "staff", actingStaffId: ownerA2 })),
  ]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => !r.ok && r.error === "last_owner").length, 1);
  const owners = (await tenant(a, (tx) => listStaff(tx))).filter((s) => s.role === "owner");
  assert.equal(owners.length, 1);

  // Put it back for the next tests.
  await db.update(staffUsers).set({ role: "owner" }).where(eq(staffUsers.id, ownerA));
  await db.update(staffUsers).set({ role: "owner" }).where(eq(staffUsers.id, ownerA2));
});

test("removing a login also logs them out, and the last owner cannot be removed", async () => {
  await createSession(db, {
    clientId: a,
    staffUserId: staffA,
    tokenHash: `tok-${run}-staffA`,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  assert.deepEqual(
    await tenant(a, (tx) => removeStaff(tx, { id: staffA, actingStaffId: ownerA })),
    {
      ok: true,
    },
  );
  assert.equal(await findStaffByEmail(db, email("s1")), null);
  const sessions = await db
    .select()
    .from(staffSessions)
    .where(eq(staffSessions.tokenHash, `tok-${run}-staffA`));
  assert.equal(sessions.length, 0);

  assert.deepEqual(
    await tenant(a, (tx) => removeStaff(tx, { id: ownerA, actingStaffId: ownerA })),
    {
      ok: false,
      error: "is_self",
    },
  );
  assert.deepEqual(
    await tenant(a, (tx) => removeStaff(tx, { id: ownerA2, actingStaffId: ownerA })),
    {
      ok: true,
    },
  );
  // Only one owner is left; a second owner trying to remove them is not possible, so check by role.
  const extra = await tenant(a, (tx) =>
    addStaff(tx, a, { email: email("x1"), role: "staff", passwordHash: "h" }),
  );
  assert.ok(extra.ok);
  assert.deepEqual(
    await tenant(a, (tx) =>
      removeStaff(tx, { id: ownerA, actingStaffId: extra.ok ? extra.id : "" }),
    ),
    { ok: false, error: "last_owner" },
  );
});

test("a password reset clears the lockout and ends sessions, except the one being kept", async () => {
  await db
    .update(staffUsers)
    .set({ failedLogins: 5, lockedUntil: new Date(Date.now() + 600_000) })
    .where(eq(staffUsers.id, ownerA));
  for (const t of ["keep", "drop"]) {
    await createSession(db, {
      clientId: a,
      staffUserId: ownerA,
      tokenHash: `tok-${run}-${t}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
  }
  const res = await tenant(a, (tx) =>
    setStaffPassword(tx, {
      id: ownerA,
      passwordHash: "new-hash",
      keepSessionHash: `tok-${run}-keep`,
    }),
  );
  assert.deepEqual(res, { ok: true });

  const me = await findStaffByEmail(db, email("o1"));
  assert.equal(me?.passwordHash, "new-hash");
  assert.equal(me?.failedLogins, 0);
  assert.equal(me?.lockedUntil, null);
  assert.equal(await tenant(a, (tx) => getStaffPasswordHash(tx, ownerA)), "new-hash");
  const left = (
    await db.select().from(staffSessions).where(eq(staffSessions.staffUserId, ownerA))
  ).map((s) => s.tokenHash);
  assert.deepEqual(left, [`tok-${run}-keep`]);

  // With nothing to keep, everything goes.
  await tenant(a, (tx) => setStaffPassword(tx, { id: ownerA, passwordHash: "newer" }));
  assert.equal(
    (await db.select().from(staffSessions).where(eq(staffSessions.staffUserId, ownerA))).length,
    0,
  );
});

test("one business cannot read or change another's team or settings", async () => {
  const theirs = (await findStaffByEmail(db, email("b1")))!;
  assert.deepEqual(
    await tenant(a, (tx) =>
      changeStaffRole(tx, { id: theirs.id, role: "staff", actingStaffId: ownerA }),
    ),
    { ok: false, error: "not_found" },
  );
  assert.deepEqual(
    await tenant(a, (tx) => removeStaff(tx, { id: theirs.id, actingStaffId: ownerA })),
    {
      ok: false,
      error: "not_found",
    },
  );
  assert.deepEqual(
    await tenant(a, (tx) => setStaffPassword(tx, { id: theirs.id, passwordHash: "evil" })),
    {
      ok: false,
    },
  );
  assert.equal(await tenant(a, (tx) => getStaffPasswordHash(tx, theirs.id)), null);
  assert.equal((await findStaffByEmail(db, email("b1")))?.passwordHash, "hb");

  // Business settings: A's call, even naming B's id, changes nothing of B's.
  await tenant(a, (tx) =>
    updateBusiness(tx, b, { name: "Hacked", timezone: "UTC", defaultLanguage: "en" }),
  );
  assert.equal((await tenant(b, (tx) => getClientProfile(tx, b))).name, "SetB");
});
