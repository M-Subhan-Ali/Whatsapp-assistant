import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FakeSpeechToText,
  OpenAiStyleSpeechToText,
  SpeechToTextError,
  summarizeSegments,
} from "./speech-to-text.ts";

const audio = new Uint8Array([79, 103, 103, 83, 1, 2, 3]);
const input = { audio, mimeType: "audio/ogg; codecs=opus" };

/** A fake service that records the request it received. */
function service(reply: Response | (() => Response)) {
  const seen: { url: string; auth: string | null; form: FormData }[] = [];
  const client = new OpenAiStyleSpeechToText({
    baseUrl: "https://api.example.com/v1/",
    apiKey: "key-123",
    model: "whisper-x",
    provider: "example",
    fetchFn: async (url, init) => {
      seen.push({
        url,
        auth: (init.headers as Record<string, string>).authorization ?? null,
        form: init.body as FormData,
      });
      return typeof reply === "function" ? reply() : reply;
    },
  });
  return { client, seen };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test("fake returns a fixed transcript and records what it was asked", async () => {
  const fake = new FakeSpeechToText({ text: "do biryani chahiye", confidence: 0.9 });
  const res = await fake.transcribe(input);
  assert.deepEqual(res, { provider: "fake", text: "do biryani chahiye", confidence: 0.9 });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]!.mimeType, "audio/ogg; codecs=opus");
});

test("fake can decide per recording", async () => {
  const fake = new FakeSpeechToText((i) => ({
    provider: "fake",
    text: i.audio.length > 5 ? "long" : "short",
  }));
  assert.equal((await fake.transcribe(input)).text, "long");
  assert.equal((await fake.transcribe({ ...input, audio: new Uint8Array(2) })).text, "short");
});

test("sends the recording, model and key to the transcription endpoint", async () => {
  const { client, seen } = service(json({ text: "  naan do  ", language: "urdu" }));
  const res = await client.transcribe(input);

  assert.equal(seen[0]!.url, "https://api.example.com/v1/audio/transcriptions");
  assert.equal(seen[0]!.auth, "Bearer key-123");
  assert.equal(seen[0]!.form.get("model"), "whisper-x");
  assert.equal(seen[0]!.form.get("response_format"), "verbose_json");
  const file = seen[0]!.form.get("file") as File;
  assert.equal(file.name, "voice.ogg");
  assert.equal(file.type, "audio/ogg; codecs=opus");
  assert.equal(file.size, audio.length);
  assert.equal(seen[0]!.form.get("language"), null);
  assert.equal(seen[0]!.form.get("prompt"), null);

  assert.deepEqual(res, { text: "naan do", language: "urdu", provider: "example" });
});

test("the language and the menu's words are passed along as hints", async () => {
  const { client, seen } = service(json({ text: "x" }));
  await client.transcribe({
    ...input,
    language: "ur",
    vocabulary: ["Chicken Karahi", "Seekh Kabab", "Chicken Karahi", "  "],
  });
  assert.equal(seen[0]!.form.get("language"), "ur");
  const prompt = String(seen[0]!.form.get("prompt"));
  assert.match(prompt, /Chicken Karahi, Seekh Kabab/);
  assert.equal(prompt.match(/Chicken Karahi/g)!.length, 1); // duplicates dropped
});

test("a very long vocabulary is cut to a safe length", async () => {
  const { client, seen } = service(json({ text: "x" }));
  await client.transcribe({
    ...input,
    vocabulary: Array.from({ length: 500 }, (_, i) => `item ${i}`),
  });
  assert.ok(String(seen[0]!.form.get("prompt")).length <= 800);
});

test("confidence and no-speech scores are read from the segments", async () => {
  const { client } = service(
    json({
      text: "do biryani",
      segments: [
        { start: 0, end: 2, avg_logprob: -0.1, no_speech_prob: 0.01 },
        { start: 2, end: 4, avg_logprob: -0.3, no_speech_prob: 0.05 },
      ],
    }),
  );
  const res = await client.transcribe(input);
  assert.ok(res.confidence! > 0.8 && res.confidence! < 0.9);
  assert.equal(res.noSpeechProbability, 0.05);
});

test("segment scores: longer segments count for more, and missing scores are left out", () => {
  const s = summarizeSegments([
    { start: 0, end: 9, avg_logprob: 0 }, // 9 s at probability 1
    { start: 9, end: 10, avg_logprob: -2.3 }, // 1 s at about 0.1
  ]);
  assert.ok(s.confidence! > 0.89 && s.confidence! < 0.92);
  assert.equal(s.noSpeechProbability, undefined);
  assert.deepEqual(summarizeSegments(undefined), {});
  assert.deepEqual(summarizeSegments([{ start: 0, end: 1 }]), {});
});

test("an empty transcript comes back as empty text, not an error", async () => {
  const { client } = service(json({ text: "" }));
  assert.equal((await client.transcribe(input)).text, "");
  const { client: bare } = service(json({}));
  assert.equal((await bare.transcribe(input)).text, "");
});

test("rate limits and outages are retryable; bad requests and bad keys are not", async () => {
  const status = async (code: number) => {
    const { client } = service(new Response("{}", { status: code }));
    try {
      await client.transcribe(input);
    } catch (e) {
      return e as SpeechToTextError;
    }
    throw new Error("expected a failure");
  };
  assert.equal((await status(429)).retryable, true);
  assert.equal((await status(503)).retryable, true);
  assert.equal((await status(400)).retryable, false);
  assert.equal((await status(401)).retryable, false);
  assert.equal((await status(413)).retryable, false);
  assert.equal((await status(503)).status, 503);
});

test("a network error or timeout is retryable", async () => {
  const client = new OpenAiStyleSpeechToText({
    baseUrl: "https://api.example.com/v1",
    apiKey: "k",
    model: "m",
    fetchFn: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    client.transcribe(input),
    (e: unknown) => e instanceof SpeechToTextError && e.retryable && e.status === 0,
  );
});

test("the API key never appears in an error message", async () => {
  const { client } = service(new Response("{}", { status: 500 }));
  await assert.rejects(
    client.transcribe(input),
    (e: unknown) => !String((e as Error).message).includes("key-123"),
  );
});
