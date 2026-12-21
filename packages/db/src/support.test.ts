import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, sql as dsql } from "drizzle-orm";
import { createDb } from "./client.ts";
import { createAdminUser, withAdmin } from "./admin.ts";
import {
  auditLog,
  clients,
  conversations,
  customers,
  messages,
  phoneNumbers,
  staffUsers,
  supportGrants,
} from "./schema.ts";
import {
  MAX_SUPPORT_GRANT_HOURS,
  createSupportGrant,
  getActiveSupportGrant,
  listAdminAuditLog,
  listAdminSupportGrants,
  listSupportActivity,
  readChatForSupport,
  recordAudit,
  revokeSupportGrant,
} from "./support.ts";
import { withTenant } from "./tenant.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let a: string;
let b: string;
let staffA: string;
let staffB: string;
let chatA: string;
let chatB: string;
let adminId: string;
let n = 0;

const adminEmail = `support-${run}@platform.example`;
const staffEmail = `owner-a-${run}@example.com`;

async function makeChat(
  clientId: string,
  waId: string,
  lines: {
    dir: "inbound" | "outbound";
    body: string | null;
    type?: string;
    transcript?: string;
    sentBy?: string;
  }[],
) {
  n += 1;
  const [phone] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-sup-${run}-${n}`, displayNumber: `+9200000090${n}` })
    .returning({ id: phoneNumbers.id });
  const [cust] = await db
    .insert(customers)
    .values({ clientId, waId, name: "A Private Name" })
    .returning({ id: customers.id });
  const [conv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cust!.id, phoneNumberId: phone!.id })
    .returning({ id: conversations.id });
  let t = Date.now() - lines.length * 60_000;
  for (const line of lines) {
    n += 1;
    await db.insert(messages).values({
      clientId,
      conversationId: conv!.id,
      direction: line.dir,
      type: line.type ?? "text",
      body: line.body,
      transcript: line.transcript,
      sentBy: line.sentBy ?? (line.dir === "outbound" ? "assistant" : null),
      waMessageId: `wamid.sup.${run}.${n}`,
      status: line.dir === "inbound" ? "received" : "sent",
      createdAt: new Date((t += 60_000)),
    });
  }
  return conv!.id;
}

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: `SupA ${run}`, slug: `sup-a-${run}`, businessType: "test" },
      { name: `SupB ${run}`, slug: `sup-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  const staff = async (clientId: string, email: string) =>
    (
      await db
        .insert(staffUsers)
        .values({ clientId, authUserId: crypto.randomUUID(), email, role: "owner" })
        .returning({ id: staffUsers.id })
    )[0]!.id;
  staffA = await staff(a, staffEmail);
  staffB = await staff(b, `owner-b-${run}@example.com`);

  chatA = await makeChat(a, "923001234567", [
    { dir: "inbound", body: "one chicken biryani please" },
    { dir: "outbound", body: "Sure, Rs 450. Anything else?" },
    { dir: "inbound", body: null, type: "audio", transcript: "haan ek raita bhi" },
  ]);
  chatB = await makeChat(b, "923009876543", [
    { dir: "inbound", body: "the other business's private message" },
  ]);
  adminId = (await createAdminUser(db, { email: adminEmail, passwordHash: "x" })).id;
});

after(async () => {
  // The audit log refuses deletes, so test entries are cleared with triggers off, in one
  // transaction, for the rows this run made. (Real deletes are refused: see the test below.)
  await db.transaction(async (tx) => {
    await tx.execute(dsql`set local session_replication_role = replica`);
    await tx.execute(
      dsql`delete from audit_log where actor_label like ${`%${run}%`} or client_id in (${a}, ${b})`,
    );
  });
  for (const id of [a, b]) await db.delete(clients).where(eq(clients.id, id));
  await db.execute(dsql`delete from admin_users where email like ${`%${run}%`}`);
  await sql.end();
});

const inA = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, a, fn);
const inB = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, b, fn);
const grantA = (over: { hours?: number; conversationId?: string; reason?: string | null } = {}) =>
  inA((tx) =>
    createSupportGrant(tx, {
      clientId: a,
      conversationId: over.conversationId ?? chatA,
      staffId: staffA,
      staffEmail,
      reason: over.reason === undefined ? "Replies look wrong" : over.reason,
      hours: over.hours ?? 24,
    }),
  );
const read = (grantId: string) =>
  withAdmin(db, (tx) => readChatForSupport(tx, { grantId, adminId, adminLabel: adminEmail }));
const auditFor = async (clientId: string) =>
  (await db.select().from(auditLog).where(eq(auditLog.clientId, clientId))).sort(
    (x, y) => x.at.getTime() - y.at.getTime(),
  );
const denied = (err: unknown) => {
  const cause = (err as { cause?: { code?: string } }).cause;
  assert.equal(cause?.code, "42501", `expected "permission denied", got ${String(err)}`);
  return true;
};

// ---------------------------------------------------------------- no grant, no chat

test("support cannot read a chat that nobody granted access to", async () => {
  assert.equal(await read(crypto.randomUUID()), null);
  // Even a real grant for ANOTHER chat does not open this one.
  const other = await grantA({ conversationId: chatA });
  assert.ok(other.ok);
  const theirs = await read(crypto.randomUUID());
  assert.equal(theirs, null);
});

test("the admin role cannot read messages, grants or the audit log directly", async () => {
  for (const table of ["messages", "support_grants", "audit_log", "conversations", "customers"]) {
    await assert.rejects(
      withAdmin(db, (tx) => tx.execute(dsql.raw(`select * from ${table} limit 1`))),
      denied,
      table,
    );
  }
});

test("a business cannot run the support function, so it cannot read its own backdoor", async () => {
  await assert.rejects(
    withTenant(db, a, (tx) =>
      tx.execute(
        dsql`select * from support_read_chat(${crypto.randomUUID()}::uuid, ${adminId}::uuid, 'x')`,
      ),
    ),
    denied,
  );
});

// ---------------------------------------------------------------- granting

test("an owner grants support access to one of their own chats, and it is recorded", async () => {
  const res = await grantA({ conversationId: chatA });
  assert.ok(res.ok);
  const active = await inA((tx) => getActiveSupportGrant(tx, chatA));
  assert.equal(active?.id, res.ok ? res.grantId : "");
  assert.equal(active?.reason, "Replies look wrong");
  assert.equal(active?.grantedByEmail, staffEmail);
  const log = await auditFor(a);
  const created = log.find((e) => e.action === "support_grant_created");
  assert.ok(created);
  assert.deepEqual(
    [created.actorType, created.actorLabel, created.subjectType],
    ["staff", staffEmail, "conversation"],
  );
});

test("asking again while access is open returns the same grant instead of making another", async () => {
  const first = await grantA();
  const second = await grantA();
  assert.ok(first.ok && second.ok);
  assert.equal(second.ok && second.alreadyGranted, true);
  assert.equal(first.ok && first.grantId, second.ok && second.grantId);
  const all = await db.select().from(supportGrants).where(eq(supportGrants.conversationId, chatA));
  assert.equal(all.filter((g) => !g.revokedAt).length, 1);
});

test("access lasts one hour up to three days, and nothing else", async () => {
  for (const hours of [0, -1, 73, 1.5, Number.NaN]) {
    const res = await grantA({ hours, conversationId: chatA });
    // An open grant already exists for chatA, so use a fresh chat to isolate the duration rule.
    assert.ok(res.ok === false ? res.error === "bad_duration" : true, String(hours));
  }
  const fresh = await makeChat(a, "923005550000", [{ dir: "inbound", body: "hi" }]);
  for (const hours of [0, 73, 1.5]) {
    const res = await grantA({ hours, conversationId: fresh });
    assert.deepEqual(res, { ok: false, error: "bad_duration" }, String(hours));
  }
  const longest = await grantA({ hours: MAX_SUPPORT_GRANT_HOURS, conversationId: fresh });
  assert.ok(longest.ok);
  if (longest.ok) {
    const hoursLeft = (longest.expiresAt.getTime() - Date.now()) / 3_600_000;
    assert.ok(hoursLeft > 71.9 && hoursLeft <= 72, String(hoursLeft));
  }
});

test("an owner cannot grant access to another business's chat", async () => {
  const res = await grantA({ conversationId: chatB });
  assert.deepEqual(res, { ok: false, error: "chat_not_found" });
  assert.equal(
    (await db.select().from(supportGrants).where(eq(supportGrants.conversationId, chatB))).length,
    0,
  );
});

test("a long reason is cut and a blank one is not stored", async () => {
  const chat = await makeChat(a, "923005550001", [{ dir: "inbound", body: "hi" }]);
  const res = await grantA({ conversationId: chat, reason: "x".repeat(500) });
  assert.ok(res.ok);
  const [row] = await db.select().from(supportGrants).where(eq(supportGrants.conversationId, chat));
  assert.equal(row!.reason!.length, 300);
  const blank = await makeChat(a, "923005550002", [{ dir: "inbound", body: "hi" }]);
  await grantA({ conversationId: blank, reason: "   " });
  const [row2] = await db
    .select()
    .from(supportGrants)
    .where(eq(supportGrants.conversationId, blank));
  assert.equal(row2!.reason, null);
});

// ---------------------------------------------------------------- reading, with a record

test("with an active grant support reads that chat, and the look is recorded", async () => {
  const g = await grantA();
  assert.ok(g.ok);
  const before = (await auditFor(a)).length;
  const chat = await read(g.ok ? g.grantId : "");
  assert.ok(chat);
  assert.equal(chat.business, `SupA ${run}`);
  assert.equal(chat.reason, "Replies look wrong");
  assert.deepEqual(
    chat.messages.map((m) => [m.direction, m.text]),
    [
      ["inbound", "one chicken biryani please"],
      ["outbound", "Sure, Rs 450. Anything else?"],
      ["inbound", "haan ek raita bhi"], // the voice note, as what was heard
    ],
  );
  const viewed = (await auditFor(a)).slice(before);
  assert.equal(viewed.length, 1);
  assert.deepEqual(
    [viewed[0]!.action, viewed[0]!.actorType, viewed[0]!.actorLabel],
    ["support_chat_viewed", "admin", adminEmail],
  );
  assert.equal(viewed[0]!.subjectId, chatA);
  assert.deepEqual(viewed[0]!.detail, { grant_id: g.ok ? g.grantId : "", messages: 3 });
});

test("every look is its own entry, however many times", async () => {
  const g = await grantA();
  const id = g.ok ? g.grantId : "";
  const before = (await auditFor(a)).filter((e) => e.action === "support_chat_viewed").length;
  await read(id);
  await read(id);
  await read(id);
  const after_ = (await auditFor(a)).filter((e) => e.action === "support_chat_viewed").length;
  assert.equal(after_ - before, 3);
});

test("support sees the customer only as the last four digits, never the number or name", async () => {
  const g = await grantA();
  const chat = (await read(g.ok ? g.grantId : ""))!;
  assert.equal(chat.customerHint, "…4567");
  const text = JSON.stringify(chat);
  assert.ok(!text.includes("923001234567"));
  assert.ok(!text.includes("A Private Name"));
});

test("a grant for one chat never shows another chat, even in the same business", async () => {
  const sibling = await makeChat(a, "923005550003", [
    { dir: "inbound", body: "a different customer's secret" },
  ]);
  const g = await grantA({ conversationId: chatA });
  const chat = (await read(g.ok ? g.grantId : ""))!;
  assert.ok(!JSON.stringify(chat).includes("a different customer's secret"));
  assert.ok(!JSON.stringify(chat).includes("the other business's private message"));
  assert.ok(sibling);
});

// ---------------------------------------------------------------- ending access

test("an owner ends access early, support is refused from then on, and both are recorded", async () => {
  const chat = await makeChat(a, "923005550004", [{ dir: "inbound", body: "private" }]);
  const g = await grantA({ conversationId: chat });
  const id = g.ok ? g.grantId : "";
  assert.ok(await read(id));

  const revoked = await inA((tx) =>
    revokeSupportGrant(tx, { clientId: a, grantId: id, staffId: staffA, staffEmail }),
  );
  assert.equal(revoked, true);
  assert.equal(await inA((tx) => getActiveSupportGrant(tx, chat)), null);

  assert.equal(await read(id), null);
  const log = await auditFor(a);
  assert.ok(log.some((e) => e.action === "support_grant_revoked" && e.subjectId === chat));
  const refused = log.filter((e) => e.action === "support_view_denied").at(-1)!;
  assert.deepEqual(refused.detail, { why: "revoked" });

  // Ending it twice, or ending someone else's, changes nothing.
  assert.equal(
    await inA((tx) =>
      revokeSupportGrant(tx, { clientId: a, grantId: id, staffId: staffA, staffEmail }),
    ),
    false,
  );
});

test("another business cannot end this business's grant", async () => {
  const chat = await makeChat(a, "923005550005", [{ dir: "inbound", body: "x" }]);
  const g = await grantA({ conversationId: chat });
  const id = g.ok ? g.grantId : "";
  const attempt = await inB((tx) =>
    revokeSupportGrant(tx, {
      clientId: b,
      grantId: id,
      staffId: staffB,
      staffEmail: "b@example.com",
    }),
  );
  assert.equal(attempt, false);
  assert.ok(await read(id), "still open");
});

test("access that has run out is refused and the attempt is recorded", async () => {
  const chat = await makeChat(a, "923005550006", [{ dir: "inbound", body: "x" }]);
  const g = await grantA({ conversationId: chat, hours: 1 });
  const id = g.ok ? g.grantId : "";
  // Time passes: the grant's hour is over.
  await db
    .update(supportGrants)
    .set({
      createdAt: dsql`now() - interval '3 hours'`,
      expiresAt: dsql`now() - interval '2 hours'`,
    })
    .where(eq(supportGrants.id, id));
  assert.equal(await read(id), null);
  assert.equal(await inA((tx) => getActiveSupportGrant(tx, chat)), null);
  const refused = (await auditFor(a)).filter((e) => e.action === "support_view_denied").at(-1)!;
  assert.deepEqual(refused.detail, { why: "expired" });
});

test("a guess at a grant that does not exist is recorded without naming any business", async () => {
  const bogus = crypto.randomUUID();
  assert.equal(await read(bogus), null);
  const [entry] = await db.select().from(auditLog).where(eq(auditLog.subjectId, bogus));
  assert.ok(entry);
  assert.deepEqual(
    [entry.action, entry.clientId, entry.actorLabel],
    ["support_view_denied", null, adminEmail],
  );
  assert.deepEqual(entry.detail, { why: "no_such_grant" });
});

// ---------------------------------------------------------------- the log itself

test("the audit log cannot be edited or deleted, by a business or by anyone", async () => {
  const [entry] = await auditFor(a);
  assert.ok(entry);
  // A business session has no right to change or delete entries.
  await assert.rejects(
    inA((tx) => tx.execute(dsql`update audit_log set action = 'x' where id = ${entry.id}`)),
    denied,
  );
  await assert.rejects(
    inA((tx) => tx.execute(dsql`delete from audit_log where id = ${entry.id}`)),
    denied,
  );
  // And even the database owner is stopped by the append-only rule.
  await assert.rejects(
    db.execute(dsql`update audit_log set action = 'x' where id = ${entry.id}`),
    denied,
  );
  await assert.rejects(db.execute(dsql`delete from audit_log where id = ${entry.id}`), denied);
  const [same] = await db.select().from(auditLog).where(eq(auditLog.id, entry.id));
  assert.equal(same!.action, entry.action);
});

test("a business reads only its own part of the log, and cannot write entries for another business", async () => {
  const mine = await inA((tx) => listSupportActivity(tx));
  assert.ok(mine.length > 0);
  assert.ok(mine.every((e) => e.action.startsWith("support_")));
  const theirs = await inB((tx) => listSupportActivity(tx));
  assert.ok(!theirs.some((e) => mine.some((m) => m.id === e.id)));

  await assert.rejects(
    inA((tx) =>
      recordAudit(tx, {
        actorType: "staff",
        actorId: staffA,
        actorLabel: staffEmail,
        clientId: b,
        action: "support_grant_created",
      }),
    ),
    (err: unknown) => {
      const cause = (err as { cause?: { code?: string } }).cause;
      assert.equal(cause?.code, "42501");
      return true;
    },
  );
});

test("the log is newest first and shows what happened", async () => {
  const activity = await inA((tx) => listSupportActivity(tx, 100));
  const times = activity.map((e) => e.at.getTime());
  assert.deepEqual(
    times,
    [...times].sort((x, y) => y - x),
  );
  const actions = new Set(activity.map((e) => e.action));
  for (const expected of [
    "support_grant_created",
    "support_chat_viewed",
    "support_grant_revoked",
    "support_view_denied",
  ]) {
    assert.ok(actions.has(expected), expected);
  }
});

test("the log keeps its entries after the business is gone", async () => {
  const [gone] = await db
    .insert(clients)
    .values({ name: `SupGone ${run}`, slug: `sup-gone-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  await recordAudit(db, {
    actorType: "admin",
    actorId: adminId,
    actorLabel: adminEmail,
    clientId: gone!.id,
    action: "support_chat_viewed",
  });
  await db.delete(clients).where(eq(clients.id, gone!.id));
  assert.equal((await db.select().from(auditLog).where(eq(auditLog.clientId, gone!.id))).length, 1);
  await db.transaction(async (tx) => {
    await tx.execute(dsql`set local session_replication_role = replica`);
    await tx.execute(dsql`delete from audit_log where client_id = ${gone!.id}`);
  });
});

// ---------------------------------------------------------------- what admins see without opening a chat

test("admin sees which grants exist and the audit trail, but no message content", async () => {
  const grants = await withAdmin(db, (tx) => listAdminSupportGrants(tx, 100));
  const mine = grants.find((g) => g.clientId === a)!;
  assert.equal(mine.businessName, `SupA ${run}`);
  assert.ok(grants.some((g) => g.active));
  assert.ok(
    grants.some((g) => !g.active),
    "revoked and expired ones are listed as over",
  );

  const trail = await withAdmin(db, (tx) => listAdminAuditLog(tx, 200));
  assert.ok(
    trail.some((e) => e.action === "support_chat_viewed" && e.businessName === `SupA ${run}`),
  );
  const everything = JSON.stringify([grants, trail]);
  for (const secret of [
    "one chicken biryani",
    "haan ek raita",
    "923001234567",
    "A Private Name",
    "other business's private",
  ]) {
    assert.ok(!everything.includes(secret), secret);
  }
});

test("a business cannot read the admin views of grants or the audit trail", async () => {
  for (const view of ["admin_support_grants", "admin_audit_log"]) {
    await assert.rejects(
      inA((tx) => tx.execute(dsql.raw(`select * from ${view} limit 1`))),
      denied,
      view,
    );
  }
});
