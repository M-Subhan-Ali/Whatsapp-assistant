import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import {
  FakeWhatsAppClient,
  WhatsAppSendError,
  createLogger,
  createSecretBox,
  generateEncryptionKey,
} from "@app/core";
import { confirmationButtons } from "@app/core";
import type { SendResult, SendTextInput, WhatsAppClient } from "@app/core";
import {
  messages,
  phoneNumbers,
  queueOutboundMessage,
  storePhoneNumberToken,
  withTenant,
} from "@app/db";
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
  async sendInteractive(): Promise<SendResult> {
    throw new WhatsAppSendError(`fail ${status}`, status);
  },
  async sendTemplate(): Promise<SendResult> {
    throw new WhatsAppSendError(`fail ${status}`, status);
  },
  async downloadMedia(): Promise<never> {
    throw new Error("not used");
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

test("uses the decrypted per-number token when one is stored", async () => {
  const secretBox = createSecretBox(generateEncryptionKey());
  await storePhoneNumberToken(t.db, t.waPhoneNumberId, "EAAG-per-number", secretBox);
  const seen: (string | undefined)[] = [];
  const whatsapp: WhatsAppClient = {
    async sendText(i): Promise<SendResult> {
      seen.push(i.accessToken);
      return { waMessageId: "wamid.tok" };
    },
    async sendInteractive(): Promise<SendResult> {
      throw new Error("not used");
    },
    async sendTemplate(): Promise<SendResult> {
      throw new Error("not used");
    },
    async downloadMedia(): Promise<never> {
      throw new Error("not used");
    },
  };
  const job = await queuedReply();
  const outcome = await sendOutbound({ db: t.db, whatsapp, log, secretBox }, job, {
    finalAttempt: false,
  });
  assert.equal(outcome, "sent");
  assert.deepEqual(seen, ["EAAG-per-number"]);
});

test("fails without retrying when the stored token cannot be decrypted", async () => {
  // token above was encrypted with a different key than this box
  const wrongBox = createSecretBox(generateEncryptionKey());
  const whatsapp = new FakeWhatsAppClient();
  const job = await queuedReply();
  const outcome = await sendOutbound({ db: t.db, whatsapp, log, secretBox: wrongBox }, job, {
    finalAttempt: false,
  });
  assert.equal(outcome, "failed");
  assert.equal(whatsapp.sent.length, 0);
  assert.equal((await row(job.messageId)).error, "token_unreadable");
});

test("fails when a token is stored but no ENCRYPTION_KEY is configured", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const job = await queuedReply();
  const outcome = await sendOutbound({ db: t.db, whatsapp, log }, job, { finalAttempt: false });
  assert.equal(outcome, "failed");
  assert.equal((await row(job.messageId)).error, "token_unreadable");
});

test("a number with no stored token uses the client default", async () => {
  await t.db
    .update(phoneNumbers)
    .set({ accessTokenEncrypted: null })
    .where(eq(phoneNumbers.waPhoneNumberId, t.waPhoneNumberId));
  const seen: (string | undefined)[] = [];
  const whatsapp: WhatsAppClient = {
    async sendText(i): Promise<SendResult> {
      seen.push(i.accessToken);
      return { waMessageId: "wamid.def" };
    },
    async sendInteractive(): Promise<SendResult> {
      throw new Error("not used");
    },
    async sendTemplate(): Promise<SendResult> {
      throw new Error("not used");
    },
    async downloadMedia(): Promise<never> {
      throw new Error("not used");
    },
  };
  const job = await queuedReply();
  await sendOutbound({ db: t.db, whatsapp, log }, job, { finalAttempt: false });
  assert.deepEqual(seen, [undefined]);
});

/** Queues a reply that carries buttons, like the AI will for order confirmations. */
async function queuedButtons(raw?: object): Promise<OutboundJob> {
  n += 1;
  const inbound = await t.seedInbound(`i${n}`, "total?", `92301${String(n).padStart(7, "0")}`);
  const interactive = raw ?? confirmationButtons("Total Rs 1,060", "english");
  const messageId = await withTenant(t.db, inbound.clientId, (tx) =>
    queueOutboundMessage(tx, {
      clientId: inbound.clientId,
      conversationId: inbound.conversationId,
      body: "Total Rs 1,060\n\n1. Yes, confirm\n2. Change order\n3. Cancel",
      interactive,
    }),
  );
  return { clientId: inbound.clientId, messageId };
}

/** A client whose button sends fail with `status`, while plain text works. */
const buttonsFail = (status: number) => {
  const sent: SendTextInput[] = [];
  const client: WhatsAppClient = {
    async sendText(input): Promise<SendResult> {
      sent.push(input);
      return { waMessageId: "wamid.plain" };
    },
    async sendInteractive(): Promise<SendResult> {
      throw new WhatsAppSendError(`buttons ${status}`, status);
    },
    async sendTemplate(): Promise<SendResult> {
      throw new Error("not used");
    },
    async downloadMedia(): Promise<never> {
      throw new Error("not used");
    },
  };
  return { client, sent };
};

test("a reply with buttons is sent as buttons, not as text", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const job = await queuedButtons();
  const outcome = await sendOutbound({ db: t.db, whatsapp, log }, job, { finalAttempt: false });
  assert.equal(outcome, "sent");
  assert.equal(whatsapp.sentInteractive.length, 1);
  assert.equal(whatsapp.sent.length, 0);
  const m = await row(job.messageId);
  assert.equal(m.type, "interactive");
  assert.equal(m.status, "sent");
});

test("if WhatsApp refuses the buttons, the plain-text version is sent instead", async () => {
  const { client, sent } = buttonsFail(400);
  const job = await queuedButtons();
  const outcome = await sendOutbound({ db: t.db, whatsapp: client, log }, job, {
    finalAttempt: false,
  });
  assert.equal(outcome, "sent");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /1\. Yes, confirm/);
  assert.equal((await row(job.messageId)).status, "sent");
});

test("a temporary error on buttons is retried as buttons, not downgraded", async () => {
  const { client, sent } = buttonsFail(503);
  const job = await queuedButtons();
  await assert.rejects(
    sendOutbound({ db: t.db, whatsapp: client, log }, job, { finalAttempt: false }),
  );
  assert.equal(sent.length, 0);
  assert.equal((await row(job.messageId)).status, "queued");
});

test("a corrupt buttons payload still gets the customer's reply, as text", async () => {
  const whatsapp = new FakeWhatsAppClient();
  const job = await queuedButtons({ kind: "buttons", body: "x", buttons: [] });
  const outcome = await sendOutbound({ db: t.db, whatsapp, log }, job, { finalAttempt: false });
  assert.equal(outcome, "sent");
  assert.equal(whatsapp.sentInteractive.length, 0);
  assert.equal(whatsapp.sent.length, 1);
});
