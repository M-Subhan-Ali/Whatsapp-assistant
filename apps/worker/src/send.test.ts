import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { FakeWhatsAppClient, WhatsAppSendError, createLogger } from "@app/core";
import type { SendResult, WhatsAppClient } from "@app/core";
import { messages } from "@app/db";
import type { OutboundJob } from "@app/db";
import { handleInbound } from "./handler.ts";
import { sendOutbound } from "./send.ts";
import { setupTestDb } from "./test-helpers.ts";

const t = setupTestDb("send");
const log = createLogger({ service: "test", level: "silent" });
let n = 0;

before(() => t.create());
after(() => t.destroy());

/** Creates an inbound message and a queued reply, like the inbound handler does. */
async function queuedReply(): Promise<OutboundJob> {
  n += 1;
  const inbound = await t.seedInbound(`s${n}`, "hello", `92300${String(n).padStart(7, "0")}`);
  let job!: OutboundJob;
  await handleInbound({ db: t.db, log, enqueueOutbound: async (j) => void (job = j) }, inbound);
  return job;
}

const row = async (id: string) =>
  (await t.db.select().from(messages).where(eq(messages.id, id)))[0]!;

const failing = (status: number): WhatsAppClient => ({
  async sendText(): Promise<SendResult> {
    throw new WhatsAppSendError(`fail ${status}`, status);
  },
});

test("sends a queued message and marks it sent", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const job = await queuedReply();
  const outcome = await sendOutbound({ db: t.db, whatsapp, log }, job, { finalAttempt: false });
  assert.equal(outcome, "sent");
  assert.equal(whatsapp.sent.length, 1);
  assert.equal(whatsapp.sent[0]!.waPhoneNumberId, t.waPhoneNumberId);
  const m = await row(job.messageId);
  assert.equal(m.status, "sent");
  assert.match(m.waMessageId ?? "", /^fake\./);
});

test("a repeated job does not send the message twice", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const job = await queuedReply();
  const deps = { db: t.db, whatsapp, log };
  assert.equal(await sendOutbound(deps, job, { finalAttempt: false }), "sent");
  assert.equal(await sendOutbound(deps, job, { finalAttempt: false }), "skipped");
  assert.equal(whatsapp.sent.length, 1);
});

test("two jobs running at the same time send only once", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const job = await queuedReply();
  const deps = { db: t.db, whatsapp, log };
  const results = await Promise.all([
    sendOutbound(deps, job, { finalAttempt: false }),
    sendOutbound(deps, job, { finalAttempt: false }),
  ]);
  assert.equal(whatsapp.sent.length, 1);
  assert.deepEqual([...results].sort(), ["sent", "skipped"]);
});

test("outside the 24-hour window the message is failed, not sent", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const job = await queuedReply();
  const later = () => new Date(Date.now() + 25 * 3600 * 1000);
  const outcome = await sendOutbound({ db: t.db, whatsapp, log, now: later }, job, {
    finalAttempt: false,
  });
  assert.equal(outcome, "failed");
  assert.equal(whatsapp.sent.length, 0);
  const m = await row(job.messageId);
  assert.equal(m.status, "failed");
  assert.equal(m.error, "outside_24h_window");
});

test("a non-retryable WhatsApp error marks the message failed without retrying", async () => {
  const job = await queuedReply();
  const outcome = await sendOutbound({ db: t.db, whatsapp: failing(400), log }, job, {
    finalAttempt: false,
  });
  assert.equal(outcome, "failed");
  const m = await row(job.messageId);
  assert.equal(m.status, "failed");
  assert.equal(m.error, "whatsapp_400");
});

test("a retryable error leaves the message queued, and the retry then succeeds", async () => {
  const job = await queuedReply();
  await assert.rejects(
    sendOutbound({ db: t.db, whatsapp: failing(503), log }, job, { finalAttempt: false }),
  );
  assert.equal((await row(job.messageId)).status, "queued");

  const whatsapp = new FakeWhatsAppClient();
  assert.equal(
    await sendOutbound({ db: t.db, whatsapp, log }, job, { finalAttempt: false }),
    "sent",
  );
  assert.equal((await row(job.messageId)).status, "sent");
});

test("a retryable error on the final attempt marks the message failed", async () => {
  const job = await queuedReply();
  await assert.rejects(
    sendOutbound({ db: t.db, whatsapp: failing(500), log }, job, { finalAttempt: true }),
  );
  const m = await row(job.messageId);
  assert.equal(m.status, "failed");
  assert.equal(m.error, "retries_exhausted");
});

test("a missing message is dropped without error", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const outcome = await sendOutbound(
    { db: t.db, whatsapp, log },
    { clientId: t.tenant.clientId, messageId: "00000000-0000-0000-0000-000000000000" },
    { finalAttempt: false },
  );
  assert.equal(outcome, "skipped");
});
