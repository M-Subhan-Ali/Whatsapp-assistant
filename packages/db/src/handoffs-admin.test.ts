import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, conversations, customers, handoffs, messages, phoneNumbers } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { countHandoffs, listHandoffs, resolveHandoff } from "./handoffs-admin.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const now = new Date("2026-12-09T10:00:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

let a: string;
let b: string;
let phoneA: string;
let phoneB: string;
let n = 0;
const chat: Record<string, string> = {};
const handoff: Record<string, string> = {};

async function chatFor(
  key: string,
  clientId: string,
  phoneId: string,
  name: string | null,
  state: "browsing" | "handed_off" = "handed_off",
  lastText: string | null = "hello",
) {
  n += 1;
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: `92300${String(n).padStart(7, "0")}`, name })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cu!.id, phoneNumberId: phoneId, state })
    .returning({ id: conversations.id });
  chat[key] = cv!.id;
  if (lastText) {
    await db.insert(messages).values({
      clientId,
      conversationId: cv!.id,
      direction: "inbound",
      body: lastText,
      waMessageId: `wamid.handoffs.${run}.${n}`,
    });
  }
}

async function flag(
  key: string,
  clientId: string,
  chatKey: string,
  reason: "complaint" | "refund" | "requested_person" | "other",
  createdAt: Date,
  opts: { note?: string; resolvedAt?: Date } = {},
) {
  const [row] = await db
    .insert(handoffs)
    .values({
      clientId,
      conversationId: chat[chatKey]!,
      reason,
      note: opts.note,
      createdAt,
      status: opts.resolvedAt ? "resolved" : "open",
      resolvedAt: opts.resolvedAt,
    })
    .returning({ id: handoffs.id });
  handoff[key] = row!.id;
}

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "HandA", slug: `hand-a-${run}`, businessType: "test" },
      { name: "HandB", slug: `hand-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  const phones = await db
    .insert(phoneNumbers)
    .values([
      { clientId: a, waPhoneNumberId: `wa-hand-a-${run}`, displayNumber: "+920000000071" },
      { clientId: b, waPhoneNumberId: `wa-hand-b-${run}`, displayNumber: "+920000000072" },
    ])
    .returning({ id: phoneNumbers.id });
  phoneA = phones[0]!.id;
  phoneB = phones[1]!.id;

  // Open handoffs: a refund (30 min) and a complaint (2 hours).
  await chatFor("refund", a, phoneA, "Ali", "handed_off", "mujhe refund chahiye");
  await flag("refund", a, "refund", "refund", ago(30), { note: "wants money back" });
  await chatFor("complaint", a, phoneA, "Sara", "handed_off", "khana kharab tha");
  await flag("complaint", a, "complaint", "complaint", ago(120));

  // Closed ones, with different resolved times.
  for (const [i, mins] of [60, 90, 150, 200, 300].entries()) {
    await chatFor(`done${i}`, a, phoneA, `Done${i}`, "browsing");
    await flag(`done${i}`, a, `done${i}`, "other", ago(mins + 30), { resolvedAt: ago(mins) });
  }

  // Another business.
  await chatFor("theirs", b, phoneB, "Rival Customer", "handed_off", "secret message");
  await flag("theirs", b, "theirs", "refund", ago(10));
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, a));
  await db.delete(clients).where(eq(clients.id, b));
  await sql.end();
});

const tenant = <T>(clientId: string, fn: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(db, clientId, fn);
const row = async (key: string) =>
  (await db.select().from(handoffs).where(eq(handoffs.id, handoff[key]!)))[0]!;
const chatState = async (key: string) =>
  (await db.select().from(conversations).where(eq(conversations.id, chat[key]!)))[0]!.state;

test("open handoffs are listed longest-waiting first, with the customer and last message", async () => {
  const { handoffs: list, next } = await tenant(a, (tx) => listHandoffs(tx, { status: "open" }));
  assert.deepEqual(
    list.map((h) => h.reason),
    ["complaint", "refund"], // 2 hours before 30 minutes
  );
  assert.equal(next, null);
  assert.equal(list[0]!.customerName, "Sara");
  assert.equal(list[0]!.lastMessage, "khana kharab tha");
  assert.equal(list[1]!.note, "wants money back");
  assert.equal(list[1]!.chatState, "handed_off");
  assert.equal(list[1]!.resolvedAt, null);
  assert.equal(list[1]!.conversationId, chat.refund);
});

test("resolved handoffs are listed most recently resolved first, and page cleanly", async () => {
  const first = await tenant(a, (tx) => listHandoffs(tx, { status: "resolved", pageSize: 2 }));
  assert.deepEqual(
    first.handoffs.map((h) => h.customerName),
    ["Done0", "Done1"],
  );
  assert.ok(first.next);
  const second = await tenant(a, (tx) =>
    listHandoffs(tx, { status: "resolved", pageSize: 2, before: first.next! }),
  );
  assert.deepEqual(
    second.handoffs.map((h) => h.customerName),
    ["Done2", "Done3"],
  );
  const third = await tenant(a, (tx) =>
    listHandoffs(tx, { status: "resolved", pageSize: 2, before: second.next! }),
  );
  assert.deepEqual(
    third.handoffs.map((h) => h.customerName),
    ["Done4"],
  );
  assert.equal(third.next, null);
  assert.deepEqual(first.handoffs[0]!.resolvedAt, ago(60));
});

test("counts match the tabs", async () => {
  assert.deepEqual(await tenant(a, (tx) => countHandoffs(tx)), { open: 2, resolved: 5 });
  assert.deepEqual(await tenant(b, (tx) => countHandoffs(tx)), { open: 1, resolved: 0 });
});

test("closing a handoff and keeping the chat leaves the assistant quiet", async () => {
  const res = await tenant(a, (tx) =>
    resolveHandoff(tx, handoff.refund!, { returnToAssistant: false }),
  );
  assert.deepEqual(res, { ok: true });
  const h = await row("refund");
  assert.equal(h.status, "resolved");
  assert.ok(h.resolvedAt);
  assert.equal(await chatState("refund"), "handed_off"); // still with the owner
});

test("closing a handoff and returning the chat brings the assistant back", async () => {
  const res = await tenant(a, (tx) =>
    resolveHandoff(tx, handoff.complaint!, { returnToAssistant: true }),
  );
  assert.deepEqual(res, { ok: true });
  assert.equal((await row("complaint")).status, "resolved");
  assert.equal(await chatState("complaint"), "browsing");
});

test("returning the chat closes every open handoff on it", async () => {
  await chatFor("twice", a, phoneA, "Twice", "handed_off");
  await flag("twiceA", a, "twice", "complaint", ago(50));
  await flag("twiceB", a, "twice", "refund", ago(40));
  await tenant(a, (tx) => resolveHandoff(tx, handoff.twiceA!, { returnToAssistant: true }));
  assert.equal((await row("twiceA")).status, "resolved");
  assert.equal((await row("twiceB")).status, "resolved");
  assert.equal(await chatState("twice"), "browsing");
});

test("closing it a second time does nothing and says so", async () => {
  assert.deepEqual(
    await tenant(a, (tx) => resolveHandoff(tx, handoff.refund!, { returnToAssistant: true })),
    { ok: false, reason: "already_resolved" },
  );
  // The earlier "keep the chat" choice was not overridden by the late click.
  assert.equal(await chatState("refund"), "handed_off");
});

test("two people closing at the same moment: exactly one wins", async () => {
  await chatFor("race", a, phoneA, "Race", "handed_off");
  await flag("race", a, "race", "other", ago(5));
  const results = await Promise.all([
    tenant(a, (tx) => resolveHandoff(tx, handoff.race!, { returnToAssistant: true })),
    tenant(a, (tx) => resolveHandoff(tx, handoff.race!, { returnToAssistant: false })),
    tenant(a, (tx) => resolveHandoff(tx, handoff.race!, { returnToAssistant: true })),
  ]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => !r.ok && r.reason === "already_resolved").length, 2);
});

test("an unknown handoff is not found", async () => {
  assert.deepEqual(
    await tenant(a, (tx) =>
      resolveHandoff(tx, "00000000-0000-4000-8000-000000000000", { returnToAssistant: true }),
    ),
    { ok: false, reason: "not_found" },
  );
});

test("one business can neither see nor close another's handoffs", async () => {
  const seen = await tenant(a, (tx) => listHandoffs(tx, { status: "open" }));
  assert.ok(!seen.handoffs.some((h) => h.customerName === "Rival Customer"));
  assert.ok(!seen.handoffs.some((h) => h.lastMessage === "secret message"));

  assert.deepEqual(
    await tenant(a, (tx) => resolveHandoff(tx, handoff.theirs!, { returnToAssistant: true })),
    { ok: false, reason: "not_found" },
  );
  assert.equal((await row("theirs")).status, "open");
  assert.equal(await chatState("theirs"), "handed_off");
});
