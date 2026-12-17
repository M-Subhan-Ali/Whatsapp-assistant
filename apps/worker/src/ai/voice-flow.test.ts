import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { MockLanguageModelV4 } from "ai/test";
import {
  createLogger,
  createSecretBox,
  FakeSpeechToText,
  FakeWhatsAppClient,
  generateEncryptionKey,
  makeVoiceNote,
  SpeechToTextError,
  WhatsAppMediaError,
  type DownloadMediaInput,
  type DownloadedMedia,
  type Transcript,
} from "@app/core";
import {
  conversations,
  knowledgeItems,
  orders,
  phoneNumbers,
  DEMO_KNOWLEDGE,
  importKnowledge,
  messages,
  storePhoneNumberToken,
  usageEvents,
  withTenant,
  handoffs,
} from "@app/db";
import type { InboundJob, OutboundJob } from "@app/db";
import { handleInbound, type HandlerDeps } from "../handler.ts";
import { setupTestDb } from "../test-helpers.ts";

const t = setupTestDb("voice");
const log = createLogger({ service: "test", level: "silent" });
const OGG = "audio/ogg; codecs=opus";

// Open all day, so the tests do not depend on the time they run at.
const ALWAYS_OPEN = Object.fromEntries(
  ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, ["00:00", "24:00"]]),
);

before(async () => {
  await t.create();
  const { clientId } = t.tenant;
  const knowledge = DEMO_KNOWLEDGE.map((k) =>
    k.kind === "hours" ? { ...k, data: { week: ALWAYS_OPEN } } : k,
  );
  await withTenant(t.db, clientId, (tx) => importKnowledge(tx, clientId, knowledge));
});
after(() => t.destroy());

// ---------------------------------------------------------------- helpers

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const answering = (text: string) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text" as const, text }],
      finishReason: { unified: "stop" as const, raw: undefined },
      usage,
      warnings: [],
    }),
  });

let mediaNo = 0;
/** Records a customer's voice note and returns the job for it. */
async function voiceNote(
  from: string,
  opts: { mime?: string; media?: DownloadedMedia | null } = {},
) {
  mediaNo += 1;
  const mediaId = `media-${t.run}-${mediaNo}`;
  const job = await t.seedInbound(`v${mediaNo}`, "", from, "audio", {
    type: "audio",
    audio: { id: mediaId, mime_type: opts.mime ?? OGG, voice: true },
  });
  return { job, mediaId };
}

function setup(opts: {
  speech: FakeSpeechToText;
  whatsapp?: FakeWhatsAppClient;
  model?: MockLanguageModelV4;
  secretBox?: ReturnType<typeof createSecretBox>;
  usdPerMinute?: number;
}) {
  const queued: OutboundJob[] = [];
  const whatsapp = opts.whatsapp ?? new FakeWhatsAppClient();
  const model = opts.model ?? answering("Chicken Biryani Rs 450 ki hai.");
  const deps: HandlerDeps = {
    db: t.db,
    log,
    enqueueOutbound: async (j) => void queued.push(j),
    ai: { model },
    voice: {
      whatsapp,
      speech: opts.speech,
      secretBox: opts.secretBox,
      usdPerMinute: opts.usdPerMinute,
    },
  };
  return { deps, queued, whatsapp, model };
}

const outbound = async (conversationId: string) =>
  (await t.db.select().from(messages).where(eq(messages.conversationId, conversationId)))
    .filter((m) => m.direction === "outbound")
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

const conversation = async (id: string) =>
  (await t.db.select().from(conversations).where(eq(conversations.id, id)))[0]!;

const say = (text: string, extra: Partial<Transcript> = {}): Partial<Transcript> => ({
  text,
  confidence: 0.92,
  noSpeechProbability: 0.01,
  ...extra,
});

const prompt = (model: MockLanguageModelV4) => JSON.stringify(model.doGenerateCalls[0]!.prompt);

// ---------------------------------------------------------------- tests

test("a voice note is transcribed, saved, and answered like typed text", async () => {
  const speech = new FakeSpeechToText(say("chicken biryani ki price kya hai"));
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005550001");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(6), mimeType: OGG });

  await handleInbound(s.deps, job);

  const [row] = await t.db.select().from(messages).where(eq(messages.id, job.messageId));
  assert.equal(row!.transcript, "chicken biryani ki price kya hai");
  assert.equal((await outbound(job.conversationId))[0]!.body, "Chicken Biryani Rs 450 ki hai.");
  // The AI saw the words, marked as coming from a voice note.
  assert.match(prompt(s.model), /\[voice note\] chicken biryani ki price kya hai/);
  assert.equal(s.model.doGenerateCalls.length, 1);
});

test("the menu's words are passed to the speech service as hints", async () => {
  const speech = new FakeSpeechToText(say("naan do"));
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005550002");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(3), mimeType: OGG });
  await handleInbound(s.deps, job);

  const vocabulary = speech.calls[0]!.vocabulary!;
  assert.ok(vocabulary.includes("Chicken Karahi (Half)"));
  assert.ok(vocabulary.includes("Seekh Kabab (4 pcs)"));
  assert.ok(vocabulary.includes("karahi")); // nicknames too
  assert.equal(speech.calls[0]!.mimeType, OGG);
});

test("unclear audio asks the customer to repeat; the AI is not asked", async () => {
  const speech = new FakeSpeechToText(say("mumble", { confidence: 0.2 }));
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005550003");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(4), mimeType: OGG });

  await handleInbound(s.deps, job);

  const [reply] = await outbound(job.conversationId);
  assert.match(reply!.body!, /saaf sunai nahi/);
  assert.equal(s.model.doGenerateCalls.length, 0);
  const [row] = await t.db.select().from(messages).where(eq(messages.id, job.messageId));
  assert.equal(row!.transcript, null); // wrong words are not kept
  assert.equal((await conversation(job.conversationId)).failedAttempts, 1);
});

test("silence and empty transcripts count as unclear too", async () => {
  for (const [i, reply] of [
    say("", {}),
    say("thank you", { noSpeechProbability: 0.95 }),
  ].entries()) {
    const speech = new FakeSpeechToText(reply);
    const s = setup({ speech });
    const { job, mediaId } = await voiceNote(`92300556000${i}`);
    s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(2), mimeType: OGG });
    await handleInbound(s.deps, job);
    assert.match((await outbound(job.conversationId))[0]!.body!, /saaf sunai nahi/);
    assert.equal(s.model.doGenerateCalls.length, 0);
  }
});

test("a second unclear voice note in a row hands the chat to the owner", async () => {
  const from = "923005550004";
  const speech = new FakeSpeechToText(say("???", { confidence: 0.1 }));
  const s = setup({ speech });

  const first = await voiceNote(from);
  s.whatsapp.addMedia(first.mediaId, { data: makeVoiceNote(3), mimeType: OGG });
  await handleInbound(s.deps, first.job);
  assert.equal((await conversation(first.job.conversationId)).state, "browsing");

  const second = await voiceNote(from);
  s.whatsapp.addMedia(second.mediaId, { data: makeVoiceNote(3), mimeType: OGG });
  await handleInbound(s.deps, second.job);

  assert.equal((await conversation(first.job.conversationId)).state, "handed_off");
  const [h] = await t.db
    .select()
    .from(handoffs)
    .where(eq(handoffs.conversationId, first.job.conversationId));
  assert.equal(h!.reason, "failed_attempts");
  const replies = await outbound(first.job.conversationId);
  assert.equal(replies.length, 2);
  assert.match(replies[1]!.body!, /Aap ka paigham/);
  assert.equal(s.model.doGenerateCalls.length, 0);
});

test("a clear voice note after an unclear one clears the strike", async () => {
  const from = "923005550005";
  let n = 0;
  const speech = new FakeSpeechToText(() => ({
    provider: "fake",
    ...(++n === 1
      ? { text: "???", confidence: 0.1 }
      : { text: "do naan chahiye", confidence: 0.9 }),
  }));
  const s = setup({ speech });

  const a = await voiceNote(from);
  s.whatsapp.addMedia(a.mediaId, { data: makeVoiceNote(3), mimeType: OGG });
  await handleInbound(s.deps, a.job);
  assert.equal((await conversation(a.job.conversationId)).failedAttempts, 1);

  const b = await voiceNote(from);
  s.whatsapp.addMedia(b.mediaId, { data: makeVoiceNote(3), mimeType: OGG });
  await handleInbound(s.deps, b.job);
  assert.equal((await conversation(a.job.conversationId)).failedAttempts, 0);
  assert.equal(s.model.doGenerateCalls.length, 1);
});

test("a recording we cannot use gets a plain reply saying what to do", async () => {
  const cases: [string, { mime?: string; media?: DownloadedMedia }, RegExp][] = [
    ["923005550006", { mime: "audio/mpeg" }, /audio file/],
    ["923005550007", { media: { data: makeVoiceNote(500), mimeType: OGG } }, /lambi/],
    ["923005550008", { media: undefined }, /khul nahi rahi/],
  ];
  for (const [from, opts, expected] of cases) {
    const speech = new FakeSpeechToText(say("x"));
    const s = setup({ speech });
    const { job, mediaId } = await voiceNote(from, { mime: opts.mime });
    if (opts.media) s.whatsapp.addMedia(mediaId, opts.media); // otherwise Meta says 404
    await handleInbound(s.deps, job);

    const [reply] = await outbound(job.conversationId);
    assert.match(reply!.body!, expected);
    assert.equal(speech.calls.length, 0);
    assert.equal(s.model.doGenerateCalls.length, 0);
  }
});

test("a problem at Meta is retried, and the voice note is then answered", async () => {
  const speech = new FakeSpeechToText(say("ek biryani"));
  const flaky = new FakeWhatsAppClient();
  let attempts = 0;
  const original = flaky.downloadMedia.bind(flaky);
  flaky.downloadMedia = async (input: DownloadMediaInput) => {
    if (++attempts === 1) throw new WhatsAppMediaError("meta down", 503);
    return original(input);
  };
  const s = setup({ speech, whatsapp: flaky });
  const { job, mediaId } = await voiceNote("923005550009");
  flaky.addMedia(mediaId, { data: makeVoiceNote(3), mimeType: OGG });

  await assert.rejects(handleInbound(s.deps, job), /will retry/);
  assert.equal((await outbound(job.conversationId)).length, 0); // nothing said yet

  await handleInbound(s.deps, job); // the queue's retry
  assert.equal((await outbound(job.conversationId)).length, 1);
});

test("a speech-service outage is retried; a retry does not transcribe twice", async () => {
  let calls = 0;
  const speech = new FakeSpeechToText(async () => {
    if (++calls === 1) throw new SpeechToTextError("overloaded", 503);
    return { provider: "fake", ...say("do naan") } as Transcript;
  });
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005550010");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(3), mimeType: OGG });

  await assert.rejects(handleInbound(s.deps, job), SpeechToTextError);
  await handleInbound(s.deps, job);
  assert.equal(calls, 2);
  assert.equal((await outbound(job.conversationId)).length, 1);

  // Transcribed once and saved: running the job again does not call the service again.
  await handleInbound(s.deps, job);
  assert.equal(calls, 2);
});

test("if the AI fails after transcription, the retry reuses the saved words", async () => {
  const speech = new FakeSpeechToText(say("ek karahi"));
  const down = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("provider down");
    },
  });
  const s1 = setup({ speech, model: down });
  const { job, mediaId } = await voiceNote("923005550011");
  s1.whatsapp.addMedia(mediaId, { data: makeVoiceNote(3), mimeType: OGG });
  await assert.rejects(handleInbound(s1.deps, job), /will retry/);
  assert.equal(speech.calls.length, 1);

  const s2 = setup({ speech, whatsapp: s1.whatsapp, model: answering("Karahi Rs 1,400 hai.") });
  await handleInbound(s2.deps, job);
  assert.equal(speech.calls.length, 1); // not paid for twice
  assert.match(prompt(s2.model), /\[voice note\] ek karahi/);
});

test("a speech service that rejects the recording hands the chat to the owner", async () => {
  const speech = new FakeSpeechToText(async () => {
    throw new SpeechToTextError("bad request", 400);
  });
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005550012");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(3), mimeType: OGG });

  await handleInbound(s.deps, job);

  assert.equal((await conversation(job.conversationId)).state, "handed_off");
  assert.equal(s.model.doGenerateCalls.length, 0);
});

test("a complaint spoken in a voice note goes straight to the owner", async () => {
  const speech = new FakeSpeechToText(say("mujhe refund chahiye khana kharab tha"));
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005550013");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(5), mimeType: OGG });

  await handleInbound(s.deps, job);

  const [h] = await t.db
    .select()
    .from(handoffs)
    .where(eq(handoffs.conversationId, job.conversationId));
  assert.equal(h!.reason, "refund");
  assert.equal(s.model.doGenerateCalls.length, 0);
});

test("the stored per-number token is used to download the recording", async () => {
  const secretBox = createSecretBox(generateEncryptionKey());
  await storePhoneNumberToken(t.db, t.waPhoneNumberId, "EAAG-per-number", secretBox);
  const seen: (string | undefined)[] = [];
  const spy = new FakeWhatsAppClient();
  const original = spy.downloadMedia.bind(spy);
  spy.downloadMedia = async (input: DownloadMediaInput) => {
    seen.push(input.accessToken);
    return original(input);
  };
  const speech = new FakeSpeechToText(say("ek naan"));
  const s = setup({ speech, whatsapp: spy, secretBox });
  const { job, mediaId } = await voiceNote("923005550014");
  spy.addMedia(mediaId, { data: makeVoiceNote(3), mimeType: OGG });

  try {
    await handleInbound(s.deps, job);
    assert.deepEqual(seen, ["EAAG-per-number"]);
  } finally {
    // The number is shared by every test here: leave it as it was found.
    await t.db
      .update(phoneNumbers)
      .set({ accessTokenEncrypted: null })
      .where(eq(phoneNumbers.waPhoneNumberId, t.waPhoneNumberId));
  }
});

test("with no speech service configured, a voice note gets the 'please type' reply", async () => {
  const model = answering("should not be sent");
  const { deps } = setup({ speech: new FakeSpeechToText(), model });
  const { job } = await voiceNote("923005550015");

  await handleInbound({ ...deps, voice: undefined }, job);

  assert.match((await outbound(job.conversationId))[0]!.body!, /sirf likhe hue/);
  assert.equal(model.doGenerateCalls.length, 0);
});

test("typed messages are untouched by all this", async () => {
  const speech = new FakeSpeechToText(say("unused"));
  const s = setup({ speech });
  const job: InboundJob = await t.seedInbound("typed1", "biryani kitne ki hai?", "923005550016");
  await handleInbound(s.deps, job);
  assert.equal(speech.calls.length, 0);
  assert.equal((await outbound(job.conversationId))[0]!.body, "Chicken Biryani Rs 450 ki hai.");
});

// ---------------------------------------------------------------- reading a voice order back

const toolCall = (toolName: string, input: () => object | Promise<object>) => async () => ({
  content: [
    {
      type: "tool-call" as const,
      toolCallId: `c-${Math.random().toString(36).slice(2)}`,
      toolName,
      input: JSON.stringify(await input()),
    },
  ],
  finishReason: { unified: "tool-calls" as const, raw: undefined },
  usage,
  warnings: [] as never[],
});
const reply = (text: string) => async () => ({
  content: [{ type: "text" as const, text }],
  finishReason: { unified: "stop" as const, raw: undefined },
  usage,
  warnings: [] as never[],
});
/** A model that plays the given steps in order, one per model call. */
const steps = (...list: (() => Promise<unknown>)[]) => {
  let i = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => (await list[Math.min(i++, list.length - 1)]!()) as never,
  });
};
const itemId = async (name: string) =>
  (
    await t.db
      .select()
      .from(knowledgeItems)
      .where(and(eq(knowledgeItems.clientId, t.tenant.clientId), eq(knowledgeItems.name, name)))
  )[0]!.id;

test("a voice order is read back with Confirm buttons; only a tap places it, never a spoken yes", async () => {
  const from = "923005570001";
  const biryani = await itemId("Chicken Biryani");

  // Turn 1: the customer asks for two biryani in a voice note.
  const one = await voiceNote(from);
  const s1 = setup({
    speech: new FakeSpeechToText(say("do chicken biryani chahiye")),
    model: steps(
      toolCall("update_order_draft", () => ({
        changes: [{ action: "add", itemId: biryani, qty: 2 }],
      })),
      toolCall("request_confirmation", () => ({})),
      reply("Maine suna: 2 x Chicken Biryani = Rs 900. Confirm karein?"),
    ),
  });
  s1.whatsapp.addMedia(one.mediaId, { data: makeVoiceNote(5), mimeType: OGG });
  await handleInbound(s1.deps, one.job);

  const [readBack] = await outbound(one.job.conversationId);
  assert.equal(readBack!.type, "interactive"); // Confirm / Change / Cancel buttons
  assert.match(readBack!.body!, /Maine suna: 2 x Chicken Biryani/);
  assert.equal((await conversation(one.job.conversationId)).state, "awaiting_confirmation");
  assert.match(prompt(s1.model), /latest message is a voice note/); // told to read it back
  assert.equal(
    (await t.db.select().from(orders).where(eq(orders.conversationId, one.job.conversationId)))
      .length,
    0,
  );

  // Turn 2: the customer just says "haan" in another voice note. The model tries to confirm.
  const two = await voiceNote(from);
  const s2 = setup({
    speech: new FakeSpeechToText(say("haan")),
    model: steps(
      toolCall("confirm_order", () => ({})),
      reply("Awaaz se confirm nahi hota. Meharbani karke Confirm button dabayein."),
    ),
  });
  s2.whatsapp.addMedia(two.mediaId, { data: makeVoiceNote(2), mimeType: OGG });
  await handleInbound(s2.deps, two.job);

  assert.equal(
    (await t.db.select().from(orders).where(eq(orders.conversationId, one.job.conversationId)))
      .length,
    0,
  ); // refused
  assert.equal((await conversation(one.job.conversationId)).state, "awaiting_confirmation");
  // The model was told why, in the tool's answer.
  assert.match(JSON.stringify(s2.model.doGenerateCalls[1]!.prompt), /spoken yes is not enough/);

  // Turn 3: the customer taps Confirm.
  const tap = await t.seedInbound("tap1", "Haan, confirm", from, "interactive");
  const s3 = setup({
    speech: new FakeSpeechToText(say("unused")),
    model: steps(
      toolCall("confirm_order", () => ({})),
      reply("Order confirm ho gaya. Total Rs 900."),
    ),
  });
  await handleInbound(s3.deps, tap);

  const placed = await t.db
    .select()
    .from(orders)
    .where(eq(orders.conversationId, one.job.conversationId));
  assert.equal(placed.length, 1);
  assert.equal(placed[0]!.totalMinor, 90000);
  assert.equal((await conversation(one.job.conversationId)).state, "confirmed");
});

test("the model cannot ask for a summary and confirm it in the same turn on an old yes", async () => {
  const from = "923005570002";
  const naan = await itemId("Naan");
  // The customer said "ok" while still choosing items. They have not seen any summary.
  await t.seedInbound("old1", "ok", from);
  const job = await t.seedInbound("old2", "ok", from);
  const model = steps(
    toolCall("update_order_draft", () => ({ changes: [{ action: "add", itemId: naan, qty: 2 }] })),
    toolCall("request_confirmation", () => ({})),
    toolCall("confirm_order", () => ({})), // tries to place it straight away
    reply("Summary bhej di hai: 2 x Naan Rs 80. Confirm karein?"),
  );

  await handleInbound(setup({ speech: new FakeSpeechToText(), model }).deps, job);

  assert.equal(
    (await t.db.select().from(orders).where(eq(orders.conversationId, job.conversationId))).length,
    0,
  );
  assert.equal((await conversation(job.conversationId)).state, "awaiting_confirmation");
  assert.match(JSON.stringify(model.doGenerateCalls[3]!.prompt), /has not seen the summary yet/);
});

// ---------------------------------------------------------------- audio deletion and billing

const speechEvents = async (conversationId: string) =>
  (
    await t.db.select().from(usageEvents).where(eq(usageEvents.conversationId, conversationId))
  ).filter((u) => u.kind === "speech_seconds");

test("speech time and cost are recorded for a transcribed voice note", async () => {
  const s = setup({ speech: new FakeSpeechToText(say("ek naan")), usdPerMinute: 0.006 });
  const { job, mediaId } = await voiceNote("923005580001");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(7.3), mimeType: OGG });

  await handleInbound(s.deps, job);

  const [event] = await speechEvents(job.conversationId);
  assert.equal(event!.quantity, 8); // 7.3 seconds, billed by the second, rounded up
  assert.equal(event!.costMicros, 730); // 7.3 s at $0.006 a minute
  assert.deepEqual(event!.metadata, { provider: "fake", seconds: 7.3 });
});

test("without a configured price the cautious default is used", async () => {
  const s = setup({ speech: new FakeSpeechToText(say("ek naan")) });
  const { job, mediaId } = await voiceNote("923005580002");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(60), mimeType: OGG });
  await handleInbound(s.deps, job);
  assert.equal((await speechEvents(job.conversationId))[0]!.costMicros, 10_000); // $0.01 a minute
});

test("unclear audio was still processed, so it is billed too", async () => {
  const s = setup({
    speech: new FakeSpeechToText(say("???", { confidence: 0.1 })),
    usdPerMinute: 0.006,
  });
  const { job, mediaId } = await voiceNote("923005580003");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(10), mimeType: OGG });

  await handleInbound(s.deps, job);

  const events = await speechEvents(job.conversationId);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.quantity, 10);
  assert.match((await outbound(job.conversationId))[0]!.body!, /saaf sunai nahi/);
});

test("nothing is billed when the speech service failed", async () => {
  const speech = new FakeSpeechToText(async () => {
    throw new SpeechToTextError("overloaded", 503);
  });
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005580004");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(5), mimeType: OGG });
  await assert.rejects(handleInbound(s.deps, job), SpeechToTextError);
  assert.equal((await speechEvents(job.conversationId)).length, 0);
});

test("a retried job is not billed twice", async () => {
  let calls = 0;
  const speech = new FakeSpeechToText(async () => {
    if (++calls === 1) throw new SpeechToTextError("overloaded", 503);
    return { provider: "fake", ...say("do naan") } as Transcript;
  });
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005580005");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(4), mimeType: OGG });

  await assert.rejects(handleInbound(s.deps, job), SpeechToTextError);
  await handleInbound(s.deps, job); // the retry by the queue
  await handleInbound(s.deps, job); // and a duplicate delivery
  assert.equal((await speechEvents(job.conversationId)).length, 1);
});

test("typed messages create no speech usage", async () => {
  const s = setup({ speech: new FakeSpeechToText(say("unused")) });
  const job = await t.seedInbound("typed2", "biryani kitne ki hai?", "923005580006");
  await handleInbound(s.deps, job);
  assert.equal((await speechEvents(job.conversationId)).length, 0);
});

test("the recording is wiped from memory as soon as it has been transcribed", async () => {
  let heardRealAudio = false;
  const speech = new FakeSpeechToText((input) => {
    heardRealAudio = input.audio.some((byte) => byte !== 0); // the service gets the real bytes
    return { provider: "fake", ...say("ek naan") } as Transcript;
  });
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005580007");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(3), mimeType: OGG });

  await handleInbound(s.deps, job);

  assert.equal(heardRealAudio, true);
  const kept = speech.calls[0]!.audio;
  assert.ok(kept.length > 0);
  assert.ok(
    kept.every((byte) => byte === 0),
    "audio bytes should have been overwritten",
  );
});

test("the recording is wiped even when the speech service fails", async () => {
  const speech = new FakeSpeechToText(async () => {
    throw new SpeechToTextError("overloaded", 503);
  });
  const s = setup({ speech });
  const { job, mediaId } = await voiceNote("923005580008");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(3), mimeType: OGG });

  await assert.rejects(handleInbound(s.deps, job), SpeechToTextError);
  assert.ok(speech.calls[0]!.audio.every((byte) => byte === 0));
});

test("only the words are kept: the message holds a media id and a transcript, no audio", async () => {
  const s = setup({ speech: new FakeSpeechToText(say("ek naan")) });
  const { job, mediaId } = await voiceNote("923005580009");
  s.whatsapp.addMedia(mediaId, { data: makeVoiceNote(3), mimeType: OGG });
  await handleInbound(s.deps, job);

  const [row] = await t.db.select().from(messages).where(eq(messages.id, job.messageId));
  assert.equal(row!.transcript, "ek naan");
  assert.deepEqual(row!.raw, {
    type: "audio",
    audio: { id: mediaId, mime_type: OGG, voice: true },
  });
});
