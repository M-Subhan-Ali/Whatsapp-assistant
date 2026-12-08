import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { clients, createDb, messages, phoneNumbers, type InboundMessage } from "@app/db";
import type { InboundJob, TenantRef } from "@app/db";
import { ingestInbound } from "./ingest.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let tenant: TenantRef;

const msg = (id: string): InboundMessage => ({
  waMessageId: `wamid.${run}.${id}`,
  from: "923009998888",
  profileName: "Test Customer",
  type: "text",
  text: "hello",
  sentAt: new Date(),
  raw: { id },
});

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Ingest", slug: `ingest-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-ingest-${run}`, displayNumber: "+920000000009" })
    .returning({ id: phoneNumbers.id });
  tenant = { clientId, phoneNumberId: p!.id };
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

const count = async () =>
  (await db.select().from(messages).where(eq(messages.clientId, clientId))).length;

test("stores a message once and queues one job", async () => {
  const jobs: InboundJob[] = [];
  const result = await ingestInbound(db, async (j) => void jobs.push(j), tenant, [msg("a")]);
  assert.deepEqual(result, { stored: 1, duplicates: 0 });
  assert.equal(await count(), 1);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.clientId, clientId);
});

test("a repeated wa_message_id is skipped and not queued again", async () => {
  const jobs: InboundJob[] = [];
  const result = await ingestInbound(db, async (j) => void jobs.push(j), tenant, [msg("a")]);
  assert.deepEqual(result, { stored: 0, duplicates: 1 });
  assert.equal(await count(), 1);
  assert.equal(jobs.length, 0);
});

test("messages from one customer share a conversation", async () => {
  await ingestInbound(db, async () => {}, tenant, [msg("b"), msg("c")]);
  const rows = await db.select().from(messages).where(eq(messages.clientId, clientId));
  assert.equal(new Set(rows.map((r) => r.conversationId)).size, 1);
});

test("if queueing fails the insert is rolled back", async () => {
  const before = await count();
  await assert.rejects(
    ingestInbound(
      db,
      async () => {
        throw new Error("queue down");
      },
      tenant,
      [msg("d")],
    ),
  );
  assert.equal(await count(), before);
  // the retry from Meta is then treated as a new message
  const jobs: InboundJob[] = [];
  const result = await ingestInbound(db, async (j) => void jobs.push(j), tenant, [msg("d")]);
  assert.equal(result.stored, 1);
});
