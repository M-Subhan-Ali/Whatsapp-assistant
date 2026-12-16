import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { tool } from "ai";
import { z } from "zod";
import { createLogger } from "@app/core";
import { conversations, createDb, customers, clients, handoffs, phoneNumbers } from "@app/db";
import { createHandoffTools, withToolErrorHandoff } from "./handoff-tools.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const log = createLogger({ service: "test", level: "silent" });
let clientId: string;
let phoneId: string;
let customerId: string;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "HT", slug: `ht-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-ht-${run}`, displayNumber: "+920000000013" })
    .returning({ id: phoneNumbers.id });
  phoneId = p!.id;
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: "923001117777" })
    .returning({ id: customers.id });
  customerId = cu!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

async function newConversation() {
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId, phoneNumberId: phoneId })
    .returning({ id: conversations.id });
  return cv!.id;
}
const stateOf = async (id: string) =>
  (await db.select().from(conversations).where(eq(conversations.id, id)))[0]!;
const reasonsOf = async (id: string) =>
  (await db.select().from(handoffs).where(eq(handoffs.conversationId, id))).map((h) => h.reason);

type Exec = (input: object, options: object) => Promise<Record<string, unknown>>;
const run_ = (t: unknown, input: object = {}) =>
  (t as { execute: Exec }).execute(input, { toolCallId: "t", messages: [] });

test("handoff_to_human hands off with the reason and note", async () => {
  const id = await newConversation();
  const tools = createHandoffTools({ db, clientId, conversationId: id });
  const res = await run_(tools.handoff_to_human, { reason: "complaint", note: "cold food" });
  assert.equal(res.handedOff, true);
  assert.equal((await stateOf(id)).state, "handed_off");
  assert.deepEqual(await reasonsOf(id), ["complaint"]);
});

test("one unclear request asks to rephrase; the second hands off", async () => {
  const id = await newConversation();
  const tools = createHandoffTools({ db, clientId, conversationId: id });

  const first = await run_(tools.report_unclear_request);
  assert.equal(first.handedOff, false);
  assert.equal(first.attempts, 1);
  assert.equal((await stateOf(id)).state, "browsing");

  const second = await run_(tools.report_unclear_request);
  assert.equal(second.handedOff, true);
  assert.equal((await stateOf(id)).state, "handed_off");
  assert.deepEqual(await reasonsOf(id), ["failed_attempts"]);
});

test("a crashing tool hands the chat off instead of failing the turn", async () => {
  const id = await newConversation();
  const boom = tool({
    description: "always breaks",
    inputSchema: z.object({}),
    execute: async (): Promise<{ ok: boolean }> => {
      throw new Error("db exploded");
    },
  });
  const ok = tool({
    description: "fine",
    inputSchema: z.object({}),
    execute: async () => ({ ok: true }),
  });
  const safe = withToolErrorHandoff({ boom, ok }, { db, clientId, conversationId: id, log });

  assert.deepEqual(await run_(safe.ok), { ok: true });
  assert.equal((await stateOf(id)).state, "browsing");

  const res = await run_(safe.boom);
  assert.equal(res.handedOff, true);
  assert.equal((await stateOf(id)).state, "handed_off");
  const [h] = await db.select().from(handoffs).where(eq(handoffs.conversationId, id));
  assert.equal(h!.reason, "tool_error");
  assert.match(h!.note!, /boom.*db exploded/);
});
