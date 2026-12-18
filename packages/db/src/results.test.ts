import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import {
  clients,
  conversations,
  customers,
  handoffs,
  messages,
  orders,
  phoneNumbers,
} from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { getResults, type ResultRange } from "./results.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const TZ = "Asia/Karachi"; // UTC+5. 16:30 UTC on 10 Dec is 9:30 pm; that day began 19:00 UTC on the 9th.
const NOW = new Date("2026-12-10T16:30:00Z");
let a: string;
let b: string;
let n = 0;

type Chat = { clientId: string; conversationId: string; customerId: string };

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "ResA", slug: `res-a-${run}`, businessType: "test", timezone: TZ },
      { name: "ResB", slug: `res-b-${run}`, businessType: "test", timezone: TZ },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  await seed();
});

after(async () => {
  for (const id of [a, b]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

async function chatFor(clientId: string): Promise<Chat> {
  n += 1;
  const [phone] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-res-${run}-${n}`, displayNumber: `+9200000009${n}` })
    .returning({ id: phoneNumbers.id });
  const [cust] = await db
    .insert(customers)
    .values({ clientId, waId: `92301${run.slice(0, 5)}${n}`.slice(0, 15) })
    .returning({ id: customers.id });
  const [conv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cust!.id, phoneNumberId: phone!.id })
    .returning({ id: conversations.id });
  return { clientId, conversationId: conv!.id, customerId: cust!.id };
}

type Say = {
  from: "customer" | "assistant" | "owner" | "notice";
  at: string;
  failed?: boolean;
};

async function talk(chat: Chat, lines: Say[]) {
  for (const line of lines) {
    n += 1;
    const inbound = line.from === "customer";
    await db.insert(messages).values({
      clientId: chat.clientId,
      conversationId: chat.conversationId,
      direction: inbound ? "inbound" : "outbound",
      type: line.from === "notice" ? "notice" : "text",
      body: "x",
      waMessageId: `wamid.res.${run}.${n}`,
      status: inbound ? "received" : line.failed ? "failed" : "sent",
      sentBy: inbound ? null : line.from === "owner" ? "owner" : "assistant",
      createdAt: new Date(line.at),
    });
  }
}

const order = (chat: Chat, totalMinor: number, at: string, status?: "cancelled") =>
  db.insert(orders).values({
    clientId: chat.clientId,
    customerId: chat.customerId,
    conversationId: chat.conversationId,
    totalMinor,
    currency: "PKR",
    createdAt: new Date(at),
    ...(status ? { status } : {}),
  });

const handoff = (chat: Chat, reason: "refund" | "complaint", at: string) =>
  db.insert(handoffs).values({
    clientId: chat.clientId,
    conversationId: chat.conversationId,
    reason,
    createdAt: new Date(at),
  });

async function seed() {
  // C1: today, two separate questions, both answered by the assistant (10 s and 50 s); ordered.
  const c1 = await chatFor(a);
  await talk(c1, [
    { from: "customer", at: "2026-12-10T06:00:00Z" },
    { from: "assistant", at: "2026-12-10T06:00:10Z" },
    { from: "customer", at: "2026-12-10T06:05:00Z" },
    { from: "assistant", at: "2026-12-10T06:05:50Z" },
  ]);
  await order(c1, 90000, "2026-12-10T06:10:00Z");

  // C2: today, a "we will reply soon" notice does not count as the reply; the owner answers after
  // 10 minutes and the chat was handed over for a refund.
  const c2 = await chatFor(a);
  await talk(c2, [
    { from: "customer", at: "2026-12-10T09:00:00Z" },
    { from: "notice", at: "2026-12-10T09:00:05Z" },
    { from: "owner", at: "2026-12-10T09:10:00Z" },
  ]);
  await handoff(c2, "refund", "2026-12-10T09:01:00Z");

  // C3: today, two messages in a row are one wait (40 s from the first); its order was cancelled.
  const c3 = await chatFor(a);
  await talk(c3, [
    { from: "customer", at: "2026-12-10T12:00:00Z" },
    { from: "customer", at: "2026-12-10T12:00:20Z" },
    { from: "assistant", at: "2026-12-10T12:00:40Z" },
  ]);
  await order(c3, 50000, "2026-12-10T12:05:00Z", "cancelled");

  // C4: yesterday only; answered in 5 s, ordered and handed over for a complaint, all yesterday.
  const c4 = await chatFor(a);
  await talk(c4, [
    { from: "customer", at: "2026-12-09T10:00:00Z" },
    { from: "assistant", at: "2026-12-09T10:00:05Z" },
  ]);
  await order(c4, 70000, "2026-12-09T10:05:00Z");
  await handoff(c4, "complaint", "2026-12-09T10:06:00Z");

  // C5: 20 days ago; only the 30-day view sees it.
  const c5 = await chatFor(a);
  await talk(c5, [
    { from: "customer", at: "2026-11-20T10:00:00Z" },
    { from: "assistant", at: "2026-11-20T10:00:30Z" },
  ]);

  // C6: today; the only reply failed to send, so it has not been answered.
  const c6 = await chatFor(a);
  await talk(c6, [
    { from: "customer", at: "2026-12-10T15:00:00Z" },
    { from: "assistant", at: "2026-12-10T15:00:02Z", failed: true },
  ]);

  // Another business, active today. It must never show up in A's numbers.
  const other = await chatFor(b);
  await talk(other, [
    { from: "customer", at: "2026-12-10T10:00:00Z" },
    { from: "assistant", at: "2026-12-10T10:00:01Z" },
  ]);
  await order(other, 999999, "2026-12-10T10:05:00Z");
  await handoff(other, "refund", "2026-12-10T10:06:00Z");
}

const results = (clientId: string, days: ResultRange) =>
  withTenant(db, clientId, (tx) => getResults(tx, { timeZone: TZ, now: NOW, days }));

test("today: chats, handoffs, orders, sales and reply times", async () => {
  const r = await results(a, 1);
  assert.equal(r.since.toISOString(), "2026-12-09T19:00:00.000Z");
  assert.equal(r.chats, 4); // C1, C2, C3, C6
  assert.equal(r.handedOffChats, 1); // C2
  assert.equal(r.chatsWithOrder, 1); // C1; C3's order was cancelled
  assert.equal(r.orders, 1);
  assert.equal(r.salesMinor, 90000);
  assert.deepEqual(r.assistantReply, { count: 3, medianSeconds: 40 }); // 10, 40, 50
  assert.deepEqual(r.personReply, { count: 1, medianSeconds: 600 });
  assert.deepEqual(r.handoffReasons, [{ reason: "refund", count: 1 }]);
});

test("7 days adds yesterday's chat, order and handoff", async () => {
  const r = await results(a, 7);
  assert.equal(r.chats, 5);
  assert.equal(r.handedOffChats, 2);
  assert.equal(r.chatsWithOrder, 2);
  assert.equal(r.orders, 2);
  assert.equal(r.salesMinor, 160000);
  assert.deepEqual(r.assistantReply, { count: 4, medianSeconds: 25 }); // 5, 10, 40, 50
  assert.deepEqual(r.personReply, { count: 1, medianSeconds: 600 });
  assert.deepEqual(r.handoffReasons, [
    { reason: "complaint", count: 1 },
    { reason: "refund", count: 1 },
  ]);
});

test("30 days reaches back to the older chat", async () => {
  const r = await results(a, 30);
  assert.equal(r.chats, 6);
  assert.deepEqual(r.assistantReply, { count: 5, medianSeconds: 30 }); // 5, 10, 30, 40, 50
});

test("a quiet business gets zeros and no reply times, not errors", async () => {
  const [empty] = await db
    .insert(clients)
    .values({ name: "ResEmpty", slug: `res-empty-${run}`, businessType: "test", timezone: TZ })
    .returning({ id: clients.id });
  try {
    const r = await results(empty!.id, 7);
    assert.equal(r.chats, 0);
    assert.equal(r.orders, 0);
    assert.equal(r.salesMinor, 0);
    assert.deepEqual(r.assistantReply, { count: 0, medianSeconds: null });
    assert.deepEqual(r.personReply, { count: 0, medianSeconds: null });
    assert.deepEqual(r.handoffReasons, []);
  } finally {
    await db.delete(clients).where(eq(clients.id, empty!.id));
  }
});

test("another business's activity is never counted", async () => {
  const mine = await results(a, 1);
  const theirs = await results(b, 1);
  assert.equal(theirs.chats, 1);
  assert.equal(theirs.salesMinor, 999999);
  assert.equal(mine.salesMinor, 90000);
});

test("the day starts at the business's own midnight, not UTC's", async () => {
  // 2:30 am UTC on the 10th is 7:30 am in Karachi, still the 10th there, so a 1-day view at that
  // moment begins at 19:00 UTC on the 9th (Karachi midnight), not at 00:00 UTC.
  const early = new Date("2026-12-10T02:30:00Z");
  const r = await withTenant(db, a, (tx) => getResults(tx, { timeZone: TZ, now: early, days: 1 }));
  assert.equal(r.since.toISOString(), "2026-12-09T19:00:00.000Z");
});
