import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, conversations, customers, messages, phoneNumbers } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { claimPendingInbound, INBOUND_DEBOUNCE_SECONDS } from "./pending-inbound.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let conversationId: string;
let n = 0;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Pending", slug: `pending-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-pending-${run}`, displayNumber: "+920000000014" })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: "923001118888" })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cu!.id, phoneNumberId: p!.id })
    .returning({ id: conversations.id });
  conversationId = cv!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

const base = Date.now();
async function say(direction: "inbound" | "outbound", body: string) {
  n += 1;
  const [row] = await db
    .insert(messages)
    .values({
      clientId,
      conversationId,
      direction,
      body,
      createdAt: new Date(base + n * 1000),
    })
    .returning({ id: messages.id });
  return row!.id;
}
const claim = (messageId: string) =>
  withTenant(db, clientId, (tx) => claimPendingInbound(tx, conversationId, messageId));

test("the debounce window is a couple of seconds", () => {
  assert.ok(INBOUND_DEBOUNCE_SECONDS >= 1 && INBOUND_DEBOUNCE_SECONDS <= 5);
});

test("earlier messages of a burst step aside for the newest", async () => {
  const a = await say("inbound", "a");
  const b = await say("inbound", "b");
  const c = await say("inbound", "c");
  assert.deepEqual(await claim(a), { action: "skip", reason: "superseded" });
  assert.deepEqual(await claim(b), { action: "skip", reason: "superseded" });
  const last = await claim(c);
  assert.equal(last.action, "reply");
  if (last.action === "reply")
    assert.deepEqual(
      last.pending.map((m) => m.body),
      ["a", "b", "c"],
    );
});

test("once a reply exists, those messages count as answered", async () => {
  const a = (await db.select().from(messages).where(eq(messages.body, "a")))[0]!.id;
  await say("outbound", "reply");
  assert.deepEqual(await claim(a), { action: "skip", reason: "already_answered" });
});

test("only messages after the last reply are in the next turn", async () => {
  const d = await say("inbound", "d");
  const res = await claim(d);
  assert.equal(res.action, "reply");
  if (res.action === "reply")
    assert.deepEqual(
      res.pending.map((m) => m.body),
      ["d"],
    );
});

test("a handed-off chat is skipped", async () => {
  await db
    .update(conversations)
    .set({ state: "handed_off" })
    .where(eq(conversations.id, conversationId));
  const e = await say("inbound", "e");
  assert.deepEqual(await claim(e), { action: "skip", reason: "handed_off" });
});

test("an unknown conversation is an error", async () => {
  await assert.rejects(
    withTenant(db, clientId, (tx) =>
      claimPendingInbound(tx, "00000000-0000-4000-8000-000000000000", "x"),
    ),
    /not found/,
  );
});

test("a holding notice does not count as answering the customer", async () => {
  await db
    .update(conversations)
    .set({ state: "browsing" })
    .where(eq(conversations.id, conversationId));
  const q = await say("inbound", "q");
  n += 1;
  await db.insert(messages).values({
    clientId,
    conversationId,
    direction: "outbound",
    type: "notice",
    body: "we will reply soon",
    createdAt: new Date(base + n * 1000),
  });
  const res = await claim(q);
  assert.equal(res.action, "reply"); // still waiting for a real answer
});
