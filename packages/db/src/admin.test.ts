import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, sql as dsql } from "drizzle-orm";
import { createDb } from "./client.ts";
import {
  alerts,
  bookings,
  clients,
  conversations,
  customers,
  knowledgeItems,
  messages,
  orders,
  ownerNotifications,
  phoneNumbers,
  staffUsers,
  usageEvents,
} from "./schema.ts";
import { withTenant } from "./tenant.ts";
import {
  clearFailedAdminLogins,
  createAdminSession,
  createAdminUser,
  deleteAdminSession,
  findAdminByEmail,
  findAdminSession,
  getClientHealth,
  getClientSetup,
  getMonthlyUsage,
  listAdminClients,
  recordFailedAdminLogin,
  withAdmin,
} from "./admin.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let busy: string;
let quiet: string;
let busyConv: string;
let n = 0;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      {
        name: "AdmBusy",
        slug: `adm-busy-${run}`,
        businessType: "test",
        dailyCostCeilingMinor: 500,
      },
      { name: "AdmQuiet", slug: `adm-quiet-${run}`, businessType: "test", status: "paused" },
    ])
    .returning({ id: clients.id });
  busy = rows[0]!.id;
  quiet = rows[1]!.id;

  const [phone] = await db
    .insert(phoneNumbers)
    .values({
      clientId: busy,
      waPhoneNumberId: `wa-adm-${run}`,
      displayNumber: "+920000000701",
      accessTokenEncrypted: "secret-token-that-admin-must-never-see",
    })
    .returning({ id: phoneNumbers.id });
  const [cust] = await db
    .insert(customers)
    .values({
      clientId: busy,
      waId: `92310${run.slice(0, 5)}`.slice(0, 15),
      name: "Private Person",
    })
    .returning({ id: customers.id });
  const [conv] = await db
    .insert(conversations)
    .values({ clientId: busy, customerId: cust!.id, phoneNumberId: phone!.id })
    .returning({ id: conversations.id });
  busyConv = conv!.id;

  const say = async (
    direction: "inbound" | "outbound",
    status: "received" | "sent" | "failed",
    ago: string,
  ) => {
    n += 1;
    await db.insert(messages).values({
      clientId: busy,
      conversationId: busyConv,
      direction,
      type: "text",
      body: "a private message the admin must never read",
      waMessageId: `wamid.adm.${run}.${n}`,
      status,
      createdAt: dsql`now() - ${ago}::interval`,
    });
  };
  await say("inbound", "received", "1 hour");
  await say("inbound", "received", "30 hours"); // older than a day
  await say("outbound", "sent", "50 minutes");
  await say("outbound", "failed", "40 minutes");
  await say("outbound", "failed", "3 days"); // old failure, not counted

  await db.insert(orders).values({
    clientId: busy,
    customerId: cust!.id,
    conversationId: busyConv,
    totalMinor: 99900,
    currency: "PKR",
  });
  await db.insert(alerts).values([
    { clientId: busy, kind: "ai_down", message: "AI was down" },
    { clientId: busy, kind: "ai_down", message: "old one", resolvedAt: new Date() },
  ]);
  await db.insert(ownerNotifications).values([
    {
      clientId: busy,
      kind: "new_order",
      refId: "00000000-0000-4000-8000-0000000000e1",
      status: "failed",
    },
    {
      clientId: busy,
      kind: "handoff",
      refId: "00000000-0000-4000-8000-0000000000e2",
      status: "sent",
    },
  ]);

  // Usage across a month boundary (UTC), with and without prices.
  const ev = (
    kind:
      "llm_input_tokens" | "llm_output_tokens" | "speech_seconds" | "call_minutes" | "wa_message",
    quantity: number,
    costMicros: number | null,
    at: string,
    waId?: string,
  ) =>
    db.insert(usageEvents).values({
      clientId: busy,
      kind,
      quantity,
      costMicros,
      createdAt: new Date(at),
      metadata: waId ? { waMessageId: waId } : {},
    });
  await ev("llm_input_tokens", 1000, 3000, "2026-11-30T23:59:59Z");
  await ev("llm_input_tokens", 2000, 6000, "2026-12-01T00:00:00Z");
  await ev("llm_output_tokens", 500, 7500, "2026-12-10T10:00:00Z");
  await ev("speech_seconds", 30, 4000, "2026-12-10T11:00:00Z");
  await ev("call_minutes", 2, 90000, "2026-12-11T11:00:00Z");
  await ev("wa_message", 1, 1000, "2026-12-12T11:00:00Z", `w1-${run}`);
  await ev("wa_message", 1, null, "2026-12-12T12:00:00Z", `w2-${run}`);
  // Spend in the last 24 hours: AI counts, WhatsApp does not.
  await db.insert(usageEvents).values([
    { clientId: busy, kind: "llm_input_tokens", quantity: 10, costMicros: 20_000 },
    {
      clientId: busy,
      kind: "wa_message",
      quantity: 1,
      costMicros: 99_000,
      metadata: { waMessageId: `w3-${run}` },
    },
  ]);
});

after(async () => {
  for (const id of [busy, quiet]) await db.delete(clients).where(eq(clients.id, id));
  await db.execute(dsql`delete from admin_users where email like ${`%${run}%`}`);
  await sql.end();
});

/**
 * Postgres refused the statement. 42501 is "permission denied"; 55000 is "cannot update this view"
 * (an aggregate view cannot be written to at all, which is refused before permissions are asked).
 */
const refused = (err: unknown) => {
  const cause = (err as { cause?: { code?: string } }).cause;
  assert.ok(
    ["42501", "55000"].includes(cause?.code ?? ""),
    `expected a refusal, got ${String(err)}`,
  );
  return true;
};

/** Postgres refused for lack of permission (code 42501), as opposed to some other failure. */
const denied = (err: unknown) => {
  const cause = (err as { cause?: { code?: string } }).cause;
  assert.equal(cause?.code, "42501", `expected "permission denied", got ${String(err)}`);
  return true;
};

// ---------------------------------------------------------------- what the admin role can reach

test("the admin role cannot read a single table: messages, customers, orders and the rest", async () => {
  const tables = [
    "messages",
    "customers",
    "orders",
    "order_items",
    "conversations",
    "bookings",
    "handoffs",
    "knowledge_items",
    "clients",
    "phone_numbers",
    "staff_users",
    "staff_sessions",
    "usage_events",
    "alerts",
    "owner_notifications",
    "booking_reminders",
    "admin_users",
    "admin_sessions",
  ];
  for (const table of tables) {
    await assert.rejects(
      withAdmin(db, (tx) => tx.execute(dsql.raw(`select * from "${table}" limit 1`))),
      denied,
      table,
    );
  }
});

test("the admin role cannot write to anything either, not even the views", async () => {
  for (const statement of [
    `insert into admin_users (email) values ('x@x')`,
    `update clients set name = 'x'`,
    `delete from messages`,
    `update monthly_usage set llm_input_tokens = 0`,
  ]) {
    await assert.rejects(
      withAdmin(db, (tx) => tx.execute(dsql.raw(statement))),
      refused,
      statement,
    );
  }
});

test("the admin role reads exactly three views", async () => {
  for (const view of ["admin_clients", "monthly_usage", "client_health"]) {
    const rows = await withAdmin(db, (tx) => tx.execute(dsql.raw(`select * from ${view}`)));
    assert.ok(Array.isArray(rows), view);
  }
});

test("no view has a column that could carry what a customer or owner wrote", async () => {
  const cols = await db.execute<{ table_name: string; column_name: string }>(dsql`
    select table_name, column_name from information_schema.columns
    where table_schema = 'public' and table_name in ('admin_clients','monthly_usage','client_health')`);
  const names = cols.map((c) => c.column_name);
  for (const forbidden of [
    "body",
    "transcript",
    "raw",
    "message",
    "notes",
    "wa_id",
    "name_customer",
    "access_token_encrypted",
    "settings",
    "password_hash",
  ]) {
    assert.ok(!names.includes(forbidden), forbidden);
  }
  // The business's own name is there (the admin needs to know who is who), the token is not.
  assert.ok(names.includes("name") && names.includes("slug"));
});

test("a business's own session cannot read admin accounts or any business's totals", async () => {
  for (const relation of [
    "admin_users",
    "admin_sessions",
    "admin_clients",
    "monthly_usage",
    "client_health",
  ]) {
    await assert.rejects(
      withTenant(db, busy, (tx) => tx.execute(dsql.raw(`select * from ${relation} limit 1`))),
      denied,
      relation,
    );
  }
});

// ---------------------------------------------------------------- what the views say

test("the client list shows setup facts but never the stored token", async () => {
  const list = await withAdmin(db, (tx) => listAdminClients(tx));
  const mine = list.find((c) => c.id === busy)!;
  assert.equal(mine.name, "AdmBusy");
  assert.equal(mine.phoneNumbers, 1);
  assert.equal(mine.allNumbersHaveToken, true);
  assert.equal(mine.dailyCostCeilingMinor, 500);
  assert.equal(mine.status, "active");
  const other = list.find((c) => c.id === quiet)!;
  assert.deepEqual(
    [other.status, other.phoneNumbers, other.allNumbersHaveToken],
    ["paused", 0, false],
  );
  assert.ok(!JSON.stringify(list).includes("secret-token"));
});

test("monthly usage adds up per month, split between AI and WhatsApp cost", async () => {
  const december = await withAdmin(db, (tx) => getMonthlyUsage(tx, "2026-12-01"));
  const row = december.find((r) => r.clientId === busy)!;
  assert.equal(row.llmInputTokens, 2000 + 10); // the 1 Dec event, and the recent one below
  assert.equal(row.llmOutputTokens, 500);
  assert.equal(row.speechSeconds, 30);
  assert.equal(row.callMinutes, 2);
  assert.equal(row.waBillableMessages, 3);
  assert.equal(row.waMessagesUnpriced, 1);
  assert.equal(row.waCostMicros, 1000 + 99_000);
  assert.equal(row.aiCostMicros, 6000 + 7500 + 4000 + 90000 + 20_000);
});

test("a month starts at UTC midnight: the last second of November is not December", async () => {
  const november = await withAdmin(db, (tx) => getMonthlyUsage(tx, "2026-11-01"));
  const row = november.find((r) => r.clientId === busy)!;
  assert.equal(row.llmInputTokens, 1000);
  assert.equal(row.aiCostMicros, 3000);
  assert.equal(row.waBillableMessages, 0);
});

test("a business that used nothing still appears, with zeros", async () => {
  const december = await withAdmin(db, (tx) => getMonthlyUsage(tx, "2026-12-01"));
  const row = december.find((r) => r.clientId === quiet)!;
  assert.deepEqual(
    [row.llmInputTokens, row.waBillableMessages, row.aiCostMicros, row.waCostMicros],
    [0, 0, 0, 0],
  );
});

test("health counts the last 24 hours and the open problems, with no content", async () => {
  const health = await withAdmin(db, (tx) => getClientHealth(tx));
  const row = health.find((h) => h.clientId === busy)!;
  assert.equal(row.inbound24h, 1);
  assert.equal(row.outbound24h, 2);
  assert.equal(row.failedMessages24h, 1);
  assert.equal(row.openAlerts, 1);
  assert.equal(row.failedOwnerAlerts24h, 1);
  assert.ok(row.lastInboundAt && Date.now() - row.lastInboundAt.getTime() < 2 * 3_600_000);
  // The last day's AI spend counts the AI event, not the WhatsApp fee.
  assert.equal(row.aiSpend24hMicros, 20_000);
  assert.ok(!JSON.stringify(health).includes("private message"));
  assert.ok(!JSON.stringify(health).includes("Private Person"));

  const idle = health.find((h) => h.clientId === quiet)!;
  assert.deepEqual(
    [idle.lastInboundAt, idle.lastUsageAt, idle.openAlerts, idle.inbound24h],
    [null, null, 0, 0],
  );
});

test("the bookings and orders of a business do not show up in any admin number", async () => {
  // The seeded order and (absent) bookings are real rows, yet nothing in the admin views counts them.
  await db.insert(bookings).values({
    clientId: busy,
    customerId: (await db.select().from(customers).where(eq(customers.clientId, busy)))[0]!.id,
    startsAt: new Date("2026-12-20T09:00:00Z"),
    endsAt: new Date("2026-12-20T10:00:00Z"),
    blockedUntil: new Date("2026-12-20T10:00:00Z"),
  });
  const view = await db.execute<{ column_name: string }>(dsql`
    select column_name from information_schema.columns
    where table_name in ('admin_clients','monthly_usage','client_health')`);
  const cols = view.map((c) => c.column_name).join(",");
  assert.ok(!/order|booking|customer/.test(cols), cols);
});

// ---------------------------------------------------------------- admin accounts

const emailFor = (name: string) => `${name}-${run}@platform.example`;

test("an admin account is found by email ignoring case, and emails are unique", async () => {
  const { id } = await createAdminUser(db, { email: emailFor("ada"), passwordHash: "hash" });
  const found = await findAdminByEmail(db, emailFor("ada").toUpperCase());
  assert.equal(found?.id, id);
  assert.equal(await findAdminByEmail(db, emailFor("nobody")), null);
  await assert.rejects(createAdminUser(db, { email: emailFor("ADA"), passwordHash: "x" }));
});

test("wrong passwords lock the account at the limit, and a right one clears the count", async () => {
  const { id } = await createAdminUser(db, { email: emailFor("lock"), passwordHash: "hash" });
  const now = new Date("2026-12-10T10:00:00Z");
  const opts = { maxFailures: 3, lockMs: 15 * 60_000, now };
  assert.equal((await recordFailedAdminLogin(db, id, opts)).locked, false);
  assert.equal((await recordFailedAdminLogin(db, id, opts)).locked, false);
  assert.equal((await recordFailedAdminLogin(db, id, opts)).locked, true);
  assert.equal(
    (await findAdminByEmail(db, emailFor("lock")))!.lockedUntil?.toISOString(),
    "2026-12-10T10:15:00.000Z",
  );
  await clearFailedAdminLogins(db, id);
  const cleared = (await findAdminByEmail(db, emailFor("lock")))!;
  assert.deepEqual([cleared.failedLogins, cleared.lockedUntil], [0, null]);
});

test("a session is found until it expires, and logging out removes it", async () => {
  const { id } = await createAdminUser(db, { email: emailFor("sess"), passwordHash: "hash" });
  const now = new Date("2026-12-10T10:00:00Z");
  await createAdminSession(db, {
    adminUserId: id,
    tokenHash: `th-${run}`,
    expiresAt: new Date(now.getTime() + 3_600_000),
  });
  assert.equal((await findAdminSession(db, `th-${run}`, now))?.email, emailFor("sess"));
  assert.equal(
    await findAdminSession(db, `th-${run}`, new Date(now.getTime() + 2 * 3_600_000)),
    null,
  );
  assert.equal(await findAdminSession(db, "unknown", now), null);
  await deleteAdminSession(db, `th-${run}`);
  assert.equal(await findAdminSession(db, `th-${run}`, now), null);
});

// ---------------------------------------------------------------- daily limit and setup views

test("health shows today's AI spend and the daily limit in millionths of a dollar", async () => {
  const health = await withAdmin(db, (tx) => getClientHealth(tx));
  const row = health.find((h) => h.clientId === busy)!;
  // The limit is stored in US cents: 500 cents is $5.00.
  assert.equal(row.dailyCeilingMicros, 5_000_000);
  // Only the AI event made just now falls in today; the older seeded ones and the WhatsApp fee do not.
  assert.equal(row.aiSpendTodayMicros, 20_000);
  const idle = health.find((h) => h.clientId === quiet)!;
  assert.deepEqual([idle.dailyCeilingMicros, idle.aiSpendTodayMicros], [null, 0]);
});

test("setup shows what is in place as counts and yes/no answers", async () => {
  const setup = await withAdmin(db, (tx) => getClientSetup(tx));
  const mine = setup.find((s) => s.clientId === busy)!;
  assert.deepEqual(
    [
      mine.phoneNumbers,
      mine.numbersWithToken,
      mine.hasCostLimit,
      mine.hasCustomerMessage,
      mine.hasOrder,
    ],
    [1, 1, true, true, true],
  );
  assert.deepEqual(
    [
      mine.hasOwnerLogin,
      mine.menuItems,
      mine.bookableServices,
      mine.hasOpeningHours,
      mine.faqsAndPolicies,
      mine.hasAlertPhone,
    ],
    [false, 0, 0, false, 0, false],
  );
  const idle = setup.find((s) => s.clientId === quiet)!;
  assert.deepEqual(
    [idle.phoneNumbers, idle.hasCostLimit, idle.hasCustomerMessage, idle.hasOrder],
    [0, false, false, false],
  );
});

test("setup counts only what customers could use, and never reveals what it is", async () => {
  await db.insert(knowledgeItems).values([
    { clientId: quiet, kind: "menu_item", name: "Tea", priceMinor: 5000 },
    {
      clientId: quiet,
      kind: "menu_item",
      name: "Sold out tea",
      priceMinor: 5000,
      available: false,
    },
    { clientId: quiet, kind: "service", name: "Haircut", durationMinutes: 30 },
    { clientId: quiet, kind: "service", name: "On enquiry" }, // no length: not bookable
    { clientId: quiet, kind: "faq", name: "Q", description: "A secret answer" },
    { clientId: quiet, kind: "policy", name: "P", description: "A secret policy" },
    {
      clientId: quiet,
      kind: "hours",
      name: "Opening hours",
      data: { week: { mon: ["09:00", "17:00"] } },
    },
  ]);
  await db
    .update(clients)
    .set({ settings: { alerts: { phone: "+923001234567", newOrders: true } } })
    .where(eq(clients.id, quiet));
  await db.insert(staffUsers).values({
    clientId: quiet,
    authUserId: crypto.randomUUID(),
    email: `owner-${run}@setup.example`,
    role: "owner",
  });

  const row = (await withAdmin(db, (tx) => getClientSetup(tx))).find((s) => s.clientId === quiet)!;
  assert.deepEqual(
    [
      row.menuItems,
      row.bookableServices,
      row.faqsAndPolicies,
      row.hasOpeningHours,
      row.hasAlertPhone,
      row.hasOwnerLogin,
    ],
    [1, 1, 2, true, true, true],
  );
  const text = JSON.stringify(row);
  for (const secret of ["Tea", "Haircut", "secret answer", "+923001234567", "setup.example"]) {
    assert.ok(!text.includes(secret), secret);
  }
});

test("an alert number that is empty counts as not set", async () => {
  await db
    .update(clients)
    .set({ settings: { alerts: { phone: "" } } })
    .where(eq(clients.id, quiet));
  const row = (await withAdmin(db, (tx) => getClientSetup(tx))).find((s) => s.clientId === quiet)!;
  assert.equal(row.hasAlertPhone, false);
});

test("the setup view is closed to businesses and has no content columns", async () => {
  await assert.rejects(
    withTenant(db, busy, (tx) => tx.execute(dsql`select * from client_setup limit 1`)),
    denied,
  );
  const cols = await db.execute<{ column_name: string }>(dsql`
    select column_name from information_schema.columns
    where table_schema = 'public' and table_name = 'client_setup'`);
  assert.deepEqual(cols.map((c) => c.column_name).sort(), [
    "bookable_services",
    "client_id",
    "faqs_and_policies",
    "has_alert_phone",
    "has_cost_limit",
    "has_customer_message",
    "has_opening_hours",
    "has_order",
    "has_owner_login",
    "menu_items",
    "numbers_unfinished",
    "numbers_with_token",
    "phone_numbers",
  ]);
});

test("setup counts only finished connections as numbers, and reports unfinished ones", async () => {
  const [pending] = await db
    .insert(phoneNumbers)
    .values({
      clientId: quiet,
      waPhoneNumberId: `wa-pending-${run}`,
      displayNumber: "+920000000999",
      accessTokenEncrypted: "enc",
      connectionStatus: "pending",
    })
    .returning({ id: phoneNumbers.id });
  const [failed] = await db
    .insert(phoneNumbers)
    .values({
      clientId: quiet,
      waPhoneNumberId: `wa-failed-${run}`,
      displayNumber: "+920000000998",
      accessTokenEncrypted: "enc",
      connectionStatus: "failed",
      connectionDetail: "register_number: refused",
    })
    .returning({ id: phoneNumbers.id });
  const unfinished = (await withAdmin(db, (tx) => getClientSetup(tx))).find(
    (s) => s.clientId === quiet,
  )!;
  assert.deepEqual(
    [unfinished.phoneNumbers, unfinished.numbersWithToken, unfinished.numbersUnfinished],
    [0, 0, 2],
  );

  // Once one finishes, it counts, and the other is still reported as unfinished.
  await db
    .update(phoneNumbers)
    .set({ connectionStatus: "connected" })
    .where(eq(phoneNumbers.id, pending!.id));
  const some = (await withAdmin(db, (tx) => getClientSetup(tx))).find((s) => s.clientId === quiet)!;
  assert.deepEqual([some.phoneNumbers, some.numbersWithToken, some.numbersUnfinished], [1, 1, 1]);
  assert.ok(failed);
  // A number set up by hand (before connections were tracked) counts as connected.
  const legacy = await db
    .insert(phoneNumbers)
    .values({
      clientId: quiet,
      waPhoneNumberId: `wa-legacy-${run}`,
      displayNumber: "+920000000997",
    })
    .returning({ status: phoneNumbers.connectionStatus });
  assert.equal(legacy[0]!.status, "connected");
});
