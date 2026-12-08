import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createLogger } from "@app/core";
import { conversations, messages } from "@app/db";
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
