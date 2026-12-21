import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import {
  clients,
  conversations,
  customers,
  messages,
  phoneNumbers,
  usageEvents,
} from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { DEFAULT_LIMITS, evaluateTurnLimits } from "./limits.ts";
import { getSpendTodayMicros, recordLlmUsage, recordSpeechUsage } from "./usage.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const now = new Date("2026-12-09T20:00:00Z"); // 01:00 on 10 Dec in Karachi
const KHI = "Asia/Karachi";
let clientId: string;
let phoneId: string;
let n = 0;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Limits", slug: `limits-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-limits-${run}`, displayNumber: "+920000000017" })
    .returning({ id: phoneNumbers.id });
  phoneId = p!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

async function newConversation() {
  n += 1;
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: `92300${String(n).padStart(7, "0")}` })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cu!.id, phoneNumberId: phoneId })
    .returning({ id: conversations.id });
  return cv!.id;
}

async function addMessages(
  conversationId: string,
  direction: "inbound" | "outbound",
  howMany: number,
  agoMs: number,
) {
  await db.insert(messages).values(
    Array.from({ length: howMany }, () => ({
      clientId,
      conversationId,
      direction,
      body: "x",
      createdAt: new Date(now.getTime() - agoMs),
    })),
  );
}

const decide = (conversationId: string, ceilingMicros: number | null = null) =>
  withTenant(db, clientId, (tx) =>
    evaluateTurnLimits(tx, { clientId, conversationId, timeZone: KHI, ceilingMicros, now }),
  );

const spend = (kind: "llm_input_tokens" | "llm_output_tokens", micros: number, at: Date) =>
  db.insert(usageEvents).values({ clientId, kind, quantity: 1, costMicros: micros, createdAt: at });

test("a normal chat is allowed", async () => {
  const id = await newConversation();
  await addMessages(id, "inbound", 3, 5_000);
  assert.deepEqual(await decide(id), { action: "allow" });
});

test("a flood within one minute is dropped, an exact-limit burst is not", async () => {
  const ok = await newConversation();
  await addMessages(ok, "inbound", DEFAULT_LIMITS.messagesPerMinute, 5_000);
  assert.equal((await decide(ok)).action, "allow");

  const flood = await newConversation();
  await addMessages(flood, "inbound", DEFAULT_LIMITS.messagesPerMinute + 1, 5_000);
  assert.deepEqual(await decide(flood), { action: "drop", reason: "rate_limit_minute" });
});

test("a steady stream over an hour is dropped", async () => {
  const id = await newConversation();
  await addMessages(id, "inbound", DEFAULT_LIMITS.messagesPerHour + 1, 30 * 60_000);
  assert.deepEqual(await decide(id), { action: "drop", reason: "rate_limit_hour" });
});

test("old messages do not count against the customer", async () => {
  const id = await newConversation();
  await addMessages(id, "inbound", 50, 2 * 60_000); // 2 minutes ago: outside the minute window
  assert.equal((await decide(id)).action, "allow");
  await addMessages(id, "inbound", 200, 2 * 3_600_000); // 2 hours ago
  assert.equal((await decide(id)).action, "allow");
});

test("a conversation with too many bot replies today goes to the owner", async () => {
  const id = await newConversation();
  await addMessages(id, "outbound", DEFAULT_LIMITS.botRepliesPerDay - 1, 3_600_000);
  assert.equal((await decide(id)).action, "allow");
  await addMessages(id, "outbound", 1, 3_600_000);
  assert.deepEqual(await decide(id), { action: "handoff", reason: "turn_cap" });
});

test("replies from yesterday do not count towards today's cap", async () => {
  const id = await newConversation();
  await addMessages(id, "outbound", 200, 25 * 3_600_000);
  assert.equal((await decide(id)).action, "allow");
});

test("recording usage stores input and output events with their costs", async () => {
  const id = await newConversation();
  await withTenant(db, clientId, (tx) =>
    recordLlmUsage(tx, {
      clientId,
      conversationId: id,
      inputTokens: 1000,
      outputTokens: 200,
      inputMicros: 3000,
      outputMicros: 3000,
    }),
  );
  const rows = await db.select().from(usageEvents).where(eq(usageEvents.conversationId, id));
  assert.deepEqual(rows.map((r) => [r.kind, r.quantity, r.costMicros]).sort(), [
    ["llm_input_tokens", 1000, 3000],
    ["llm_output_tokens", 200, 3000],
  ]);
});

test("spend is counted from the start of the business's own day", async () => {
  await db.delete(usageEvents).where(eq(usageEvents.clientId, clientId));
  // 18:00 UTC on 9 Dec is 23:00 on 9 Dec in Karachi: yesterday there, though the same UTC day.
  await spend("llm_input_tokens", 4_000_000, new Date("2026-12-09T18:00:00Z"));
  // 19:30 UTC on 9 Dec is 00:30 on 10 Dec in Karachi: today.
  await spend("llm_input_tokens", 1_000_000, new Date("2026-12-09T19:30:00Z"));
  await spend("llm_output_tokens", 500_000, new Date("2026-12-09T19:45:00Z"));
  const total = await withTenant(db, clientId, (tx) => getSpendTodayMicros(tx, clientId, KHI, now));
  assert.equal(total, 1_500_000);
});

test("over the daily ceiling pauses the AI, under it allows", async () => {
  const id = await newConversation();
  // Spend today is $1.50 from the previous test.
  assert.equal((await decide(id, 2_000_000)).action, "allow");
  assert.deepEqual(await decide(id, 1_500_000), {
    action: "pause",
    reason: "cost_ceiling",
    spentMicros: 1_500_000,
    ceilingMicros: 1_500_000,
  });
  assert.equal((await decide(id, null)).action, "allow"); // no ceiling set
});

test("close to the daily ceiling still allows the reply but says so, from 80% up", async () => {
  const id = await newConversation();
  // Spend today is $1.50. A $1.875 ceiling makes that exactly 80%.
  assert.deepEqual(await decide(id, 1_875_000), {
    action: "allow",
    nearCeiling: { spentMicros: 1_500_000, ceilingMicros: 1_875_000 },
  });
  // Just under 80% is an ordinary allow, with nothing extra on it.
  assert.deepEqual(await decide(id, 1_876_000), { action: "allow" });
  // At and over 100% the AI is paused, never merely warned about.
  assert.equal((await decide(id, 1_500_000)).action, "pause");
  assert.equal((await decide(id, 1_000_000)).action, "pause");
  // No ceiling, no warning.
  assert.deepEqual(await decide(id, null), { action: "allow" });
});

test("a flood is dropped even when the budget is also used up", async () => {
  const id = await newConversation();
  await addMessages(id, "inbound", DEFAULT_LIMITS.messagesPerMinute + 5, 5_000);
  assert.equal((await decide(id, 1)).action, "drop");
});

test("speech usage is recorded and counts toward the client's daily spend", async () => {
  const id = await newConversation();
  const before = await withTenant(db, clientId, (tx) =>
    getSpendTodayMicros(tx, clientId, KHI, new Date()),
  );

  await withTenant(db, clientId, (tx) =>
    recordSpeechUsage(tx, {
      clientId,
      conversationId: id,
      seconds: 7.3,
      costMicros: 730,
      provider: "example",
    }),
  );

  const [event] = (
    await db.select().from(usageEvents).where(eq(usageEvents.conversationId, id))
  ).filter((u) => u.kind === "speech_seconds");
  assert.equal(event!.quantity, 8); // rounded up to whole seconds
  assert.equal(event!.costMicros, 730);
  assert.deepEqual(event!.metadata, { provider: "example", seconds: 7.3 });

  const after = await withTenant(db, clientId, (tx) =>
    getSpendTodayMicros(tx, clientId, KHI, new Date()),
  );
  assert.equal(after - before, 730);
});
