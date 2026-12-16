import { test } from "node:test";
import assert from "node:assert/strict";
import { loadWorkerEnv, resolveAiConfig } from "./config.ts";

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
