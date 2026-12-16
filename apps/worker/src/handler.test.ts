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

const outboundBodies = async (conversationId: string) =>
  (await t.db.select().from(messages).where(eq(messages.conversationId, conversationId)))
    .filter((m) => m.direction === "outbound")
    .map((m) => m.body);

test("a burst of messages gets one reply that covers all of them", async () => {
  const queued: OutboundJob[] = [];
  const deps = { db: t.db, log, enqueueOutbound: async (j: OutboundJob) => void queued.push(j) };
  const from = "923007775555";
  const m1 = await t.seedInbound("b1", "biryani", from);
  const m2 = await t.seedInbound("b2", "2 plate", from);
  const m3 = await t.seedInbound("b3", "aur ek naan", from);

  // Each message queues a job; the earlier two step aside for the newest one.
  await handleInbound(deps, m1);
  await handleInbound(deps, m2);
  assert.equal(queued.length, 0);

  await handleInbound(deps, m3);
  assert.equal(queued.length, 1);
  assert.deepEqual(await outboundBodies(m1.conversationId), [
    "Received: biryani\n2 plate\naur ek naan",
  ]);
});

test("re-running jobs of an answered burst never replies twice", async () => {
  const queued: OutboundJob[] = [];
  const deps = { db: t.db, log, enqueueOutbound: async (j: OutboundJob) => void queued.push(j) };
  const [prior] = await t.db
    .select()
    .from(messages)
    .where(eq(messages.waMessageId, `wamid.${t.run}.b3`));
  const again = {
    clientId: t.tenant.clientId,
    conversationId: prior!.conversationId,
    messageId: prior!.id,
  };
  await handleInbound(deps, again);
  const first = {
    ...again,
    messageId: (
      await t.db
        .select()
        .from(messages)
        .where(eq(messages.waMessageId, `wamid.${t.run}.b1`))
    )[0]!.id,
  };
  await handleInbound(deps, first);
  assert.equal(queued.length, 0);
  assert.equal((await outboundBodies(again.conversationId)).length, 1);
});

test("a message after the reply starts a new turn with only the new messages", async () => {
  const deps = { db: t.db, log, enqueueOutbound: async () => {} };
  const next = await t.seedInbound("b4", "total kitna hua", "923007775555");
  await handleInbound(deps, next);
  const bodies = await outboundBodies(next.conversationId);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1], "Received: total kitna hua");
});

test("a complaint inside a burst hands the whole chat off", async () => {
  const queued: OutboundJob[] = [];
  const deps = { db: t.db, log, enqueueOutbound: async (j: OutboundJob) => void queued.push(j) };
  const from = "923007776677";
  const m1 = await t.seedInbound("c1", "khana kharab tha", from);
  const m2 = await t.seedInbound("c2", "ok", from);
  await handleInbound(deps, m1);
  assert.equal(queued.length, 0);
  await handleInbound(deps, m2);
  const [conv] = await t.db
    .select()
    .from(conversations)
    .where(eq(conversations.id, m1.conversationId));
  assert.equal(conv!.state, "handed_off");
  assert.equal(queued.length, 1);
});

test("a tapped button counts as what the customer said", async () => {
  const queued: OutboundJob[] = [];
  const deps = { db: t.db, log, enqueueOutbound: async (j: OutboundJob) => void queued.push(j) };
  const tap = await t.seedInbound("t1", "Cancel", "923007778888", "interactive");
  await handleInbound(deps, tap);
  assert.equal(queued.length, 1);
  assert.deepEqual(await outboundBodies(tap.conversationId), ["Received: Cancel"]);
});

test("a long backlog is cut to the latest messages in one turn", async () => {
  const deps = { db: t.db, log, enqueueOutbound: async () => {} };
  const from = "923007779999";
  let last!: Awaited<ReturnType<typeof t.seedInbound>>;
  for (let i = 1; i <= 14; i++) last = await t.seedInbound(`flood${i}`, `msg ${i}`, from);
  await handleInbound(deps, last);
  const [body] = await outboundBodies(last.conversationId);
  const lines = body!.replace("Received: ", "").split("\n");
  assert.equal(lines.length, 10);
  assert.equal(lines[0], "msg 5");
  assert.equal(lines[9], "msg 14");
});
