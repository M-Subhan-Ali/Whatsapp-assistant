import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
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
  DEMO_KNOWLEDGE,
  importKnowledge,
  messages,
  storePhoneNumberToken,
  withTenant,
  handoffs,
} from "@app/db";
import type { InboundJob, OutboundJob } from "@app/db";
import { handleInbound, type HandlerDeps } from "../handler.ts";
import { setupTestDb } from "../test-helpers.ts";

const t = setupTestDb("voice");
const log = createLogger({ service: "test", level: "silent" });
const OGG = "audio/ogg; codecs=opus";

before(async () => {
  await t.create();
  const { clientId } = t.tenant;
  await withTenant(t.db, clientId, (tx) => importKnowledge(tx, clientId, DEMO_KNOWLEDGE));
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
}) {
  const queued: OutboundJob[] = [];
  const whatsapp = opts.whatsapp ?? new FakeWhatsAppClient();
  const model = opts.model ?? answering("Chicken Biryani Rs 450 ki hai.");
  const deps: HandlerDeps = {
    db: t.db,
    log,
    enqueueOutbound: async (j) => void queued.push(j),
    ai: { model },
    voice: { whatsapp, speech: opts.speech, secretBox: opts.secretBox },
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

  await handleInbound(s.deps, job);
  assert.deepEqual(seen, ["EAAG-per-number"]);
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
