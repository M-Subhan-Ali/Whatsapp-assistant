import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import {
  clients,
  conversations,
  createDb,
  customers,
  DEMO_KNOWLEDGE,
  importKnowledge,
  phoneNumbers,
  withTenant,
} from "@app/db";
import { loadBusinessHours, readAfterHoursMode } from "./business-hours.ts";
import { createOrderTools } from "./order-tools.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let withHours: { id: string; timezone: string; settings: unknown };
let withoutHours: { id: string; timezone: string; settings: unknown };
let conversationId: string;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "Hours", slug: `hours-${run}`, businessType: "test", timezone: "Asia/Karachi" },
      { name: "NoHours", slug: `nohours-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id, timezone: clients.timezone, settings: clients.settings });
  withHours = rows[0]!;
  withoutHours = rows[1]!;
  await withTenant(db, withHours.id, (tx) => importKnowledge(tx, withHours.id, DEMO_KNOWLEDGE));

  const [p] = await db
    .insert(phoneNumbers)
    .values({
      clientId: withHours.id,
      waPhoneNumberId: `wa-hours-${run}`,
      displayNumber: "+920000000015",
    })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId: withHours.id, waId: "923001119999" })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId: withHours.id, customerId: cu!.id, phoneNumberId: p!.id })
    .returning({ id: conversations.id });
  conversationId = cv!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, withHours.id));
  await db.delete(clients).where(eq(clients.id, withoutHours.id));
  await sql.end();
});

// 2026-12-09 is a Wednesday; Karachi is UTC+5.
const afternoon = new Date("2026-12-09T10:00:00Z"); // 15:00
const lateNight = new Date("2026-12-09T19:30:00Z"); // 00:30 Thursday

test("open during opening hours: orders allowed", async () => {
  const res = await loadBusinessHours(db, withHours, afternoon);
  assert.deepEqual(res.openStatus, { open: true, closesAt: "23:30" });
  assert.equal(res.closedMessage, null);
});

test("closed outside opening hours: orders blocked with the reopening time", async () => {
  const res = await loadBusinessHours(db, withHours, lateNight);
  assert.equal(res.openStatus?.open, false);
  assert.match(res.closedMessage!, /closed right now and opens today at 12:00/);
});

test("an owner who accepts advance orders is never blocked", async () => {
  const res = await loadBusinessHours(
    db,
    { ...withHours, settings: { afterHours: "take_orders" } },
    lateNight,
  );
  assert.equal(res.openStatus?.open, false);
  assert.equal(res.afterHoursMode, "take_orders");
  assert.equal(res.closedMessage, null);
});

test("a client with no opening hours is treated as always open", async () => {
  const res = await loadBusinessHours(db, withoutHours, lateNight);
  assert.deepEqual(res, { openStatus: null, afterHoursMode: "info_only", closedMessage: null });
});

test("the after-hours setting defaults safely", () => {
  assert.equal(readAfterHoursMode({}), "info_only");
  assert.equal(readAfterHoursMode(null), "info_only");
  assert.equal(readAfterHoursMode({ afterHours: "nonsense" }), "info_only");
  assert.equal(readAfterHoursMode({ afterHours: "take_orders" }), "take_orders");
});

type Exec = (input: object, options: object) => Promise<{ ok: boolean; error?: string }>;
const call = (t: unknown, input: object = {}) =>
  (t as { execute: Exec }).execute(input, { toolCallId: "t", messages: [] });

test("while closed, the order tools refuse but browsing still works", async () => {
  const closedMessage = "The business is closed right now and opens today at 12:00.";
  const tools = createOrderTools({
    db,
    clientId: withHours.id,
    conversationId,
    currency: "PKR",
    closedMessage,
  });

  const add = await call(tools.update_order_draft, {
    changes: [{ action: "add", itemId: "00000000-0000-4000-8000-000000000000", qty: 1 }],
  });
  assert.deepEqual(add, { ok: false, error: closedMessage });
  assert.deepEqual(await call(tools.request_confirmation), { ok: false, error: closedMessage });
  assert.deepEqual(await call(tools.confirm_order), { ok: false, error: closedMessage });

  assert.equal((await call(tools.search_menu, { query: "biryani" })).ok, true);
  assert.equal((await call(tools.get_order_summary)).ok, true);
});
