import { test } from "node:test";
import assert from "node:assert/strict";
import { loadWorkerEnv, resolveAiConfig, resolveSpeechConfig } from "./config.ts";

const base = { DATABASE_URL: "postgres://x/y" };
const ai = (extra: Record<string, string>) => resolveAiConfig(loadWorkerEnv({ ...base, ...extra }));

test("without a model the worker runs in echo mode", () => {
  assert.equal(ai({}), null);
  assert.equal(ai({ AI_MODEL: "" }), null); // an empty line in .env counts as not set
  assert.equal(ai({ AI_MODEL: "   " }), null);
});

test("a model alone uses the default prices", () => {
  assert.deepEqual(ai({ AI_MODEL: "anthropic/claude-haiku-5-5" }), {
    model: "anthropic/claude-haiku-5-5",
    fallbackModel: undefined,
    pricing: undefined,
  });
});

test("a fallback model and prices are read", () => {
  assert.deepEqual(
    ai({
      AI_MODEL: "anthropic/claude-sonnet-5-5",
      AI_FALLBACK_MODEL: "anthropic/claude-haiku-5-5",
      AI_INPUT_USD_PER_MTOK: "3",
      AI_OUTPUT_USD_PER_MTOK: "15",
    }),
    {
      model: "anthropic/claude-sonnet-5-5",
      fallbackModel: "anthropic/claude-haiku-5-5",
      pricing: { inputUsdPerMTok: 3, outputUsdPerMTok: 15 },
    },
  );
});

test("giving only one price, or a bad price, is an error", () => {
  assert.throws(() => ai({ AI_MODEL: "a/b", AI_INPUT_USD_PER_MTOK: "3" }), /both/i);
  assert.throws(
    () => ai({ AI_MODEL: "a/b", AI_INPUT_USD_PER_MTOK: "free", AI_OUTPUT_USD_PER_MTOK: "15" }),
    /positive/,
  );
  assert.throws(
    () => ai({ AI_MODEL: "a/b", AI_INPUT_USD_PER_MTOK: "0", AI_OUTPUT_USD_PER_MTOK: "15" }),
    /positive/,
  );
});

const stt = (extra: Record<string, string>) =>
  resolveSpeechConfig(loadWorkerEnv({ DATABASE_URL: "postgres://x/y", ...extra }));

test("without speech settings, voice notes are not transcribed", () => {
  assert.equal(stt({}), null);
  assert.equal(stt({ STT_BASE_URL: "", STT_API_KEY: "", STT_MODEL: "" }), null);
});

test("speech settings are read when all three are set", () => {
  assert.deepEqual(
    stt({
      STT_BASE_URL: "https://api.example.com/v1",
      STT_API_KEY: "k",
      STT_MODEL: "whisper-x",
      STT_PROVIDER: "example",
    }),
    {
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      model: "whisper-x",
      provider: "example",
      usdPerMinute: undefined,
    },
  );
  assert.equal(
    stt({ STT_BASE_URL: "https://a/v1", STT_API_KEY: "k", STT_MODEL: "m" })!.provider,
    "speech-to-text",
  );
});

test("partial or unsafe speech settings are errors", () => {
  assert.throws(() => stt({ STT_API_KEY: "k" }), /together/);
  assert.throws(() => stt({ STT_BASE_URL: "https://a/v1", STT_MODEL: "m" }), /together/);
  assert.throws(
    () => stt({ STT_BASE_URL: "http://a/v1", STT_API_KEY: "k", STT_MODEL: "m" }),
    /https/,
  );
});

test("the speech price per minute is optional, and must be a positive number", () => {
  const base = { STT_BASE_URL: "https://a/v1", STT_API_KEY: "k", STT_MODEL: "m" };
  assert.equal(stt(base)!.usdPerMinute, undefined);
  assert.equal(stt({ ...base, STT_USD_PER_MINUTE: "0.006" })!.usdPerMinute, 0.006);
  assert.equal(stt({ ...base, STT_USD_PER_MINUTE: "" })!.usdPerMinute, undefined);
  assert.throws(() => stt({ ...base, STT_USD_PER_MINUTE: "free" }), /positive/);
  assert.throws(() => stt({ ...base, STT_USD_PER_MINUTE: "0" }), /positive/);
  assert.throws(() => stt({ ...base, STT_USD_PER_MINUTE: "-1" }), /positive/);
});
