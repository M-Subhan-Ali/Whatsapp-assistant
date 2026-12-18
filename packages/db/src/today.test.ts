import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import {
  bookings,
  clients,
  conversations,
  customers,
  handoffs,
  messages,
  orderItems,
  orders,
  phoneNumbers,
} from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { getTodaySummary } from "./today.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const KHI = "Asia/Karachi"; // UTC+5. 2026-12-09 15:00 here is 10:00 UTC; the day began 19:00 UTC on 8 Dec.
const now = new Date("2026-12-09T10:00:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const at = (iso: string) => new Date(iso);

let a: string;
let b: string;
let phoneA: string;
let phoneB: string;
let n = 0;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "TodayA", slug: `today-a-${run}`, businessType: "test", timezone: KHI },
      { name: "TodayB", slug: `today-b-${run}`, businessType: "test", timezone: KHI },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  const phones = await db
    .insert(phoneNumbers)
    .values([
      { clientId: a, waPhoneNumberId: `wa-today-a-${run}`, displayNumber: "+920000000031" },
      { clientId: b, waPhoneNumberId: `wa-today-b-${run}`, displayNumber: "+920000000032" },
    ])
    .returning({ id: phoneNumbers.id });
  phoneA = phones[0]!.id;
  phoneB = phones[1]!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, a));
  await db.delete(clients).where(eq(clients.id, b));
  await sql.end();
});

async function customer(clientId: string, name: string | null) {
  n += 1;
  const [c] = await db
    .insert(customers)
    .values({ clientId, waId: `92300${String(n).padStart(7, "0")}`, name })
    .returning({ id: customers.id, waId: customers.waId });
  return c!;
}

async function conversation(clientId: string, phoneId: string, customerId: string) {
  const [c] = await db
    .insert(conversations)
    .values({ clientId, customerId, phoneNumberId: phoneId })
    .returning({ id: conversations.id });
  return c!.id;
}

async function order(
  clientId: string,
  customerId: string,
  o: { status: "new" | "preparing" | "completed" | "cancelled"; total: number; createdAt: Date },
  items: { name: string; quantity: number }[] = [],
) {
  const [row] = await db
    .insert(orders)
    .values({
      clientId,
      customerId,
      status: o.status,
      totalMinor: o.total,
      createdAt: o.createdAt,
    })
    .returning({ id: orders.id });
  if (items.length) {
    await db
      .insert(orderItems)
      .values(items.map((i) => ({ clientId, orderId: row!.id, unitPriceMinor: 100, ...i })));
  }
  return row!.id;
}

async function say(
  clientId: string,
  conversationId: string,
  direction: "inbound" | "outbound",
  createdAt: Date,
  extra: { type?: string; body?: string | null; transcript?: string } = {},
) {
  n += 1;
  await db.insert(messages).values({
    clientId,
    conversationId,
    direction,
    createdAt,
    waMessageId: `wamid.today.${run}.${n}`,
    type: extra.type ?? "text",
    body: extra.body === undefined ? "hello" : extra.body,
    transcript: extra.transcript,
  });
}

const summary = (clientId: string, extra: { limit?: number } = {}) =>
  withTenant(db, clientId, (tx) => getTodaySummary(tx, { timeZone: KHI, now, ...extra }));

test("orders: new ones need action, today's takings skip cancelled and earlier days", async () => {
  const ali = await customer(a, "Ali");
  const sara = await customer(a, null);

  const o1 = await order(a, ali.id, { status: "new", total: 90000, createdAt: ago(10) }, [
    { name: "Chicken Biryani", quantity: 2 },
    { name: "Naan", quantity: 1 },
  ]);
  const o2 = await order(a, sara.id, {
    status: "new",
    total: 4000,
    createdAt: at("2026-12-08T10:00:00Z"),
  });
  await order(a, ali.id, { status: "preparing", total: 45000, createdAt: ago(60) });
  await order(a, ali.id, { status: "cancelled", total: 100000, createdAt: ago(30) });
  // Karachi midnight is 19:00 UTC: one minute either side decides which day an order belongs to.
  await order(a, ali.id, {
    status: "completed",
    total: 1000,
    createdAt: at("2026-12-08T19:01:00Z"),
  });
  await order(a, ali.id, {
    status: "completed",
    total: 5000,
    createdAt: at("2026-12-08T18:59:00Z"),
  });

  const s = await summary(a);
  assert.deepEqual(
    s.newOrders.map((o) => o.id),
    [o1, o2], // newest first, and yesterday's unhandled order still needs attention
  );
  assert.equal(s.newOrderCount, 2);
  assert.equal(s.newOrders[0]!.items.includes("2 x Chicken Biryani"), true);
  assert.equal(s.newOrders[0]!.items.includes("1 x Naan"), true);
  assert.equal(s.newOrders[0]!.customerName, "Ali");
  assert.equal(s.newOrders[1]!.customerName, null);
  assert.equal(s.newOrders[1]!.items, "");

  // o1 + preparing + the 00:01 order. Cancelled and the 23:59 order are not today's.
  assert.equal(s.ordersToday, 3);
  assert.equal(s.salesTodayMinor, 90000 + 45000 + 1000);
});

test("bookings: only today's live ones, in time order", async () => {
  const c = await customer(a, "Bilal");
  const booking = (startsAt: string, status: "pending" | "confirmed" | "cancelled" | "done") =>
    db.insert(bookings).values({
      clientId: a,
      customerId: c.id,
      startsAt: at(startsAt),
      endsAt: new Date(at(startsAt).getTime() + 30 * 60_000),
      blockedUntil: new Date(at(startsAt).getTime() + 30 * 60_000),
      status,
      notes: status,
    });
  await booking("2026-12-09T11:00:00Z", "confirmed"); // 16:00 today
  await booking("2026-12-09T09:00:00Z", "pending"); //   14:00 today
  await booking("2026-12-09T12:00:00Z", "cancelled"); // cancelled: hidden
  await booking("2026-12-09T13:00:00Z", "done"); //      done: hidden
  await booking("2026-12-10T05:00:00Z", "confirmed"); // 10:00 tomorrow: not today
  await booking("2026-12-08T18:00:00Z", "confirmed"); // 23:00 yesterday: not today

  const s = await summary(a);
  assert.deepEqual(
    s.bookingsToday.map((x) => x.notes),
    ["pending", "confirmed"],
  );
  assert.equal(s.bookingsToday[0]!.customerName, "Bilal");
});

test("handoffs: open ones only, the longest-waiting first", async () => {
  const c = await customer(a, "Hina");
  const conv = await conversation(a, phoneA, c.id);
  const h = (reason: "refund" | "complaint", createdAt: Date, status: "open" | "resolved") =>
    db.insert(handoffs).values({
      clientId: a,
      conversationId: conv,
      reason,
      status,
      note: `${reason} ${status}`,
      createdAt,
    });
  await h("complaint", ago(30), "open");
  await h("refund", ago(120), "open");
  await h("complaint", ago(300), "resolved");

  const s = await summary(a);
  assert.deepEqual(
    s.openHandoffs.map((x) => x.note),
    ["refund open", "complaint open"],
  );
  assert.equal(s.openHandoffCount, 2);
  assert.equal(s.openHandoffs[0]!.customerName, "Hina");
  assert.equal(s.openHandoffs[0]!.conversationId, conv);
});

test("waiting chats: the customer spoke last, a while ago, and no real reply came", async () => {
  const waiting = await customer(a, "Waiting");
  const tooRecent = await customer(a, "Recent");
  const answered = await customer(a, "Answered");
  const notice = await customer(a, "Notice");
  const voice = await customer(a, "Voice");

  const cW = await conversation(a, phoneA, waiting.id);
  await say(a, cW, "inbound", ago(10), { body: "kya time lagega?" });

  const cR = await conversation(a, phoneA, tooRecent.id);
  await say(a, cR, "inbound", new Date(now.getTime() - 30_000)); // 30 seconds ago

  const cA = await conversation(a, phoneA, answered.id);
  await say(a, cA, "inbound", ago(20));
  await say(a, cA, "outbound", ago(19));

  const cN = await conversation(a, phoneA, notice.id);
  await say(a, cN, "inbound", ago(15), { body: "price?" });
  await say(a, cN, "outbound", ago(14), { type: "notice", body: "we will reply soon" });

  const cV = await conversation(a, phoneA, voice.id);
  await say(a, cV, "inbound", ago(40), { type: "audio", body: null, transcript: "ek biryani" });

  const s = await summary(a);
  const names = s.waitingChats.map((w) => w.customerName);
  assert.ok(names.includes("Voice") && names.includes("Waiting") && names.includes("Notice"));
  assert.ok(!names.includes("Recent"), "a chat answered within moments is not waiting");
  assert.ok(!names.includes("Answered"));

  // Oldest first: the voice note (40 min) before the typed question (10 min).
  assert.ok(names.indexOf("Voice") < names.indexOf("Waiting"));
  assert.ok(names.indexOf("Waiting") > names.indexOf("Notice")); // the notice chat is older (15 vs 10 min)
  const v = s.waitingChats.find((w) => w.customerName === "Voice")!;
  assert.equal(v.lastMessage, "[voice note] ek biryani");
  assert.deepEqual(v.waitingSince, ago(40));
  assert.equal(s.waitingChatCount, s.waitingChats.length);
});

test("a list limit shortens the lists but not the counts", async () => {
  const s = await summary(a, { limit: 1 });
  assert.equal(s.newOrders.length, 1);
  assert.equal(s.newOrderCount, 2);
  assert.equal(s.openHandoffs.length, 1);
  assert.equal(s.openHandoffCount, 2);
  assert.equal(s.waitingChats.length, 1);
  assert.ok(s.waitingChatCount >= 3);
});

test("one business never sees another's orders, handoffs or chats", async () => {
  const other = await customer(b, "Other");
  await order(b, other.id, { status: "new", total: 777777, createdAt: ago(5) });
  const conv = await conversation(b, phoneB, other.id);
  await db.insert(handoffs).values({ clientId: b, conversationId: conv, reason: "refund" });
  await say(b, conv, "inbound", ago(20));

  const sa = await summary(a);
  assert.ok(!sa.newOrders.some((o) => o.customerName === "Other"));
  assert.equal(sa.salesTodayMinor, 90000 + 45000 + 1000);
  assert.ok(!sa.waitingChats.some((w) => w.customerName === "Other"));

  const sb = await summary(b);
  assert.equal(sb.newOrderCount, 1);
  assert.equal(sb.salesTodayMinor, 777777);
  assert.equal(sb.openHandoffCount, 1);
  assert.equal(sb.waitingChatCount, 1);
  assert.equal(sb.bookingsToday.length, 0);
});

test("a business with nothing going on gets an empty, valid summary", async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Quiet", slug: `today-quiet-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  try {
    const s = await summary(c!.id);
    assert.deepEqual(s, {
      newOrders: [],
      newOrderCount: 0,
      ordersToday: 0,
      salesTodayMinor: 0,
      bookingsToday: [],
      openHandoffs: [],
      openHandoffCount: 0,
      waitingChats: [],
      waitingChatCount: 0,
    });
  } finally {
    await db.delete(clients).where(eq(clients.id, c!.id));
  }
});
