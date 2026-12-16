import { test } from "node:test";
import assert from "node:assert/strict";
import { centsToMicros, costMicros, splitCostMicros } from "./llm-cost.ts";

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
