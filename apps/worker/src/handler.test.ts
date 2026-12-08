import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { FakeWhatsAppClient, createLogger } from "@app/core";
import {
  clients,
  conversations,
  createDb,
  messages,
  phoneNumbers,
  storeInboundMessage,
  withTenant,
} from "@app/db";
import type { InboundJob, TenantRef } from "@app/db";
import { handleInbound } from "./handler.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const log = createLogger({ service: "test", level: "silent" });
const run = Date.now().toString(36);
let clientId: string;
let tenant: TenantRef;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Worker", slug: `worker-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-worker-${run}`, displayNumber: "+920000000008" })
    .returning({ id: phoneNumbers.id });
  tenant = { clientId, phoneNumberId: p!.id };
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

async function seedInbound(id: string, text: string, from = "923007776666"): Promise<InboundJob> {
  const saved = await withTenant(db, clientId, (tx) =>
    storeInboundMessage(tx, tenant, {
      waMessageId: `wamid.${run}.${id}`,
      from,
      type: "text",
      text,
      sentAt: new Date(),
      raw: {},
    }),
  );
  return { clientId, ...saved! };
}

test("replies to a text message and stores the outbound message", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const job = await seedInbound("1", "menu?");
  await handleInbound({ db, whatsapp, log }, job);

  assert.equal(whatsapp.sent.length, 1);
  assert.equal(whatsapp.sent[0]!.to, "923007776666");
  assert.equal(whatsapp.sent[0]!.waPhoneNumberId, `wa-worker-${run}`);
  assert.equal(whatsapp.sent[0]!.text, "Received: menu?");

  const out = await db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, job.conversationId));
  const reply = out.find((m) => m.direction === "outbound");
  assert.equal(reply?.body, "Received: menu?");
  assert.equal(reply?.status, "sent");
});

test("stays silent when the conversation is handed off", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const job = await seedInbound("2", "hello", "923007770000");
  await db
    .update(conversations)
    .set({ state: "handed_off" })
    .where(eq(conversations.id, job.conversationId));
  await handleInbound({ db, whatsapp, log }, job);
  assert.equal(whatsapp.sent.length, 0);
});

test("throws when the message does not exist so the job is retried", async () => {
  const whatsapp = new FakeWhatsAppClient();
  await assert.rejects(
    handleInbound(
      { db, whatsapp, log },
      { clientId, conversationId: "x", messageId: "00000000-0000-0000-0000-000000000000" },
    ),
    /not found/,
  );
});
