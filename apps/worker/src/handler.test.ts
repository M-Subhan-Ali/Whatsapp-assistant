import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createLogger } from "@app/core";
import { conversations, handoffs, messages } from "@app/db";
import type { OutboundJob } from "@app/db";
import { handleInbound } from "./handler.ts";
import { setupTestDb } from "./test-helpers.ts";

const t = setupTestDb("handler");
const log = createLogger({ service: "test", level: "silent" });

before(() => t.create());
after(() => t.destroy());

test("queues a reply and an outbound job for a text message", async () => {
  const queued: OutboundJob[] = [];
  const job = await t.seedInbound("1", "menu?");
  await handleInbound({ db: t.db, log, enqueueOutbound: async (j) => void queued.push(j) }, job);

  const rows = await t.db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, job.conversationId));
  const reply = rows.find((m) => m.direction === "outbound");
  assert.equal(reply?.body, "Received: menu?");
  assert.equal(reply?.status, "queued");
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.messageId, reply!.id);
});

test("stays silent when the conversation is handed off", async () => {
  const queued: OutboundJob[] = [];
  const job = await t.seedInbound("2", "hello", "923007770000");
  await t.db
    .update(conversations)
    .set({ state: "handed_off" })
    .where(eq(conversations.id, job.conversationId));
  await handleInbound({ db: t.db, log, enqueueOutbound: async (j) => void queued.push(j) }, job);
  assert.equal(queued.length, 0);
});

test("rolls back the reply if queueing fails", async () => {
  const job = await t.seedInbound("3", "hi", "923007771111");
  await assert.rejects(
    handleInbound(
      {
        db: t.db,
        log,
        enqueueOutbound: async () => {
          throw new Error("queue down");
        },
      },
      job,
    ),
  );
  const rows = await t.db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, job.conversationId));
  assert.equal(rows.filter((m) => m.direction === "outbound").length, 0);
});

test("throws when the message does not exist so the job is retried", async () => {
  await assert.rejects(
    handleInbound(
      { db: t.db, log, enqueueOutbound: async () => {} },
      {
        clientId: t.tenant.clientId,
        conversationId: "x",
        messageId: "00000000-0000-0000-0000-000000000000",
      },
    ),
    /not found/,
  );
});

test("a refund demand is handed to the owner with a notice, without the AI", async () => {
  const queued: OutboundJob[] = [];
  const job = await t.seedInbound("4", "mujhe refund chahiye", "923007772222");
  await handleInbound({ db: t.db, log, enqueueOutbound: async (j) => void queued.push(j) }, job);

  const [conv] = await t.db
    .select()
    .from(conversations)
    .where(eq(conversations.id, job.conversationId));
  assert.equal(conv!.state, "handed_off");
  const [h] = await t.db.select().from(handoffs).where(eq(handoffs.conversationId, conv!.id));
  assert.equal(h!.reason, "refund");
  assert.equal(h!.status, "open");

  const out = (
    await t.db.select().from(messages).where(eq(messages.conversationId, conv!.id))
  ).filter((m) => m.direction === "outbound");
  assert.equal(out.length, 1);
  assert.match(out[0]!.body!, /Aap ka paigham/);
  assert.equal(queued.length, 1);
});

test("after a handoff, further messages get no reply and no second handoff", async () => {
  const queued: OutboundJob[] = [];
  const first = await t.seedInbound("5", "I want to speak to the manager", "923007773333");
  await handleInbound({ db: t.db, log, enqueueOutbound: async (j) => void queued.push(j) }, first);
  const second = await t.seedInbound("6", "hello??", "923007773333");
  await handleInbound({ db: t.db, log, enqueueOutbound: async (j) => void queued.push(j) }, second);

  assert.equal(queued.length, 1); // only the first notice
  const all = await t.db
    .select()
    .from(handoffs)
    .where(eq(handoffs.conversationId, first.conversationId));
  assert.equal(all.length, 1);
});

test("a normal message is not handed off", async () => {
  const job = await t.seedInbound("7", "biryani kitne ki hai?", "923007774444");
  await handleInbound({ db: t.db, log, enqueueOutbound: async () => {} }, job);
  const [conv] = await t.db
    .select()
    .from(conversations)
    .where(eq(conversations.id, job.conversationId));
  assert.equal(conv!.state, "browsing");
});
