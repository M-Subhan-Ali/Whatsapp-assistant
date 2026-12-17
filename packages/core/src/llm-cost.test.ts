import { test } from "node:test";
import assert from "node:assert/strict";
import {
  centsToMicros,
  costMicros,
  DEFAULT_SPEECH_USD_PER_MINUTE,
  speechCostMicros,
  splitCostMicros,
} from "./llm-cost.ts";

const pricing = { inputUsdPerMTok: 3, outputUsdPerMTok: 15 };

test("a million input tokens at $3 cost $3, i.e. 3,000,000 micros", () => {
  assert.equal(costMicros({ inputTokens: 1_000_000, outputTokens: 0 }, pricing), 3_000_000);
});

test("input and output are priced separately", () => {
  assert.equal(costMicros({ inputTokens: 2000, outputTokens: 300 }, pricing), 6000 + 4500);
});

test("a small call is never free", () => {
  const price = { inputUsdPerMTok: 0.25, outputUsdPerMTok: 1.25 };
  assert.equal(costMicros({ inputTokens: 1, outputTokens: 0 }, price), 1);
  assert.equal(costMicros({ inputTokens: 0, outputTokens: 0 }, price), 0);
});

test("the split adds up to roughly the total", () => {
  const usage = { inputTokens: 1234, outputTokens: 567 };
  const { inputMicros, outputMicros } = splitCostMicros(usage, pricing);
  assert.equal(inputMicros, 3702);
  assert.equal(outputMicros, 8505);
  assert.ok(inputMicros + outputMicros >= costMicros(usage, pricing));
});

test("cents convert to micros", () => {
  assert.equal(centsToMicros(500), 5_000_000); // $5.00
});

test("a minute of speech costs the per-minute price", () => {
  assert.equal(speechCostMicros(60, 0.006), 6000); // $0.006
  assert.equal(speechCostMicros(30, 0.006), 3000);
});

test("speech cost is rounded up, and zero seconds are free", () => {
  assert.equal(speechCostMicros(1, 0.006), 100);
  assert.equal(speechCostMicros(7.3, 0.006), 730);
  assert.equal(speechCostMicros(0.01, 0.006), 1);
  assert.equal(speechCostMicros(0, 0.006), 0);
});

test("the default price is used when none is given", () => {
  assert.equal(speechCostMicros(60), DEFAULT_SPEECH_USD_PER_MINUTE * 1_000_000);
});
