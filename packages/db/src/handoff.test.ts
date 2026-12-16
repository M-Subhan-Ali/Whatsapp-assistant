import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, conversations, customers, handoffs, phoneNumbers } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import {
  FAILED_ATTEMPTS_LIMIT,
  handOffConversation,
  recordFailedAttempt,
  resetFailedAttempts,
  resumeConversation,
} from "./handoff.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let conversationId: string;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Handoff", slug: `handoff-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-handoff-${run}`, displayNumber: "+920000000012" })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: "923001116666" })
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

const tenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, clientId, fn);
const state = async () =>
  (await db.select().from(conversations).where(eq(conversations.id, conversationId)))[0]!;
const openHandoffs = async () =>
  (await db.select().from(handoffs).where(eq(handoffs.conversationId, conversationId))).filter(
    (h) => h.status === "open",
  );

test("handing off records the reason and silences the bot", async () => {
  const res = await tenant((tx) =>
    handOffConversation(tx, conversationId, "refund", "wants money back"),
  );
  assert.equal(res.alreadyHandedOff, false);
  assert.equal((await state()).state, "handed_off");
  const [h] = await openHandoffs();
  assert.equal(h!.reason, "refund");
  assert.equal(h!.note, "wants money back");
});

test("handing off twice does not create a second handoff", async () => {
  const again = await tenant((tx) => handOffConversation(tx, conversationId, "complaint"));
  assert.equal(again.alreadyHandedOff, true);
  assert.equal((await openHandoffs()).length, 1);
});

test("a handoff works from any state, including mid-order", async () => {
  await resumeConversation_();
  await db
    .update(conversations)
    .set({ state: "awaiting_confirmation" })
    .where(eq(conversations.id, conversationId));
  await tenant((tx) => handOffConversation(tx, conversationId, "requested_person"));
  assert.equal((await state()).state, "handed_off");
});

async function resumeConversation_() {
  await tenant((tx) => resumeConversation(tx, conversationId));
}

test("the owner can resume: handoffs close and the counter clears", async () => {
  await db
    .update(conversations)
    .set({ failedAttempts: 1 })
    .where(eq(conversations.id, conversationId));
  assert.equal(await tenant((tx) => resumeConversation(tx, conversationId)), true);
  const s = await state();
  assert.equal(s.state, "browsing");
  assert.equal(s.failedAttempts, 0);
  assert.equal((await openHandoffs()).length, 0);
  const all = await db.select().from(handoffs).where(eq(handoffs.conversationId, conversationId));
  assert.ok(all.every((h) => h.status === "resolved" && h.resolvedAt));
});

test("resuming a chat that is not handed off does nothing", async () => {
  assert.equal(await tenant((tx) => resumeConversation(tx, conversationId)), false);
});

test("failed attempts count up and can be reset", async () => {
  assert.equal(await tenant((tx) => recordFailedAttempt(tx, conversationId)), 1);
  assert.equal(
    await tenant((tx) => recordFailedAttempt(tx, conversationId)),
    FAILED_ATTEMPTS_LIMIT,
  );
  await tenant((tx) => resetFailedAttempts(tx, conversationId));
  assert.equal((await state()).failedAttempts, 0);
});

test("unknown conversations are errors", async () => {
  const missing = "00000000-0000-4000-8000-000000000000";
  await assert.rejects(
    tenant((tx) => handOffConversation(tx, missing, "other")),
    /not found/,
  );
  await assert.rejects(
    tenant((tx) => recordFailedAttempt(tx, missing)),
    /not found/,
  );
});
