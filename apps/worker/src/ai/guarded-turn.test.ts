import { test } from "node:test";
import assert from "node:assert/strict";
import { tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { collectKnownAmounts, runGuardedTurn } from "./guarded-turn.ts";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const stop = { unified: "stop", raw: undefined } as const;
const say = (text: string) => async () => ({
  content: [{ type: "text" as const, text }],
  finishReason: stop,
  usage,
  warnings: [],
});

/** A model that gives each reply in turn, one per call. */
const scripted = (...replies: string[]) => {
  let i = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => say(replies[Math.min(i++, replies.length - 1)]!)(),
  });
};

const base = {
  staticBlock: "S",
  dynamicBlock: "D",
  history: [{ role: "user" as const, content: "biryani kitne ki hai" }],
  knownAmountsMinor: [45000, 4000],
  handedOffBeforeTurn: false,
};

test("a correct reply goes out as is", async () => {
  const res = await runGuardedTurn({ ...base, model: scripted("Chicken Biryani Rs 450") });
  assert.equal(res.action, "send");
  if (res.action === "send") assert.equal(res.text, "Chicken Biryani Rs 450");
});

test("an invented price is sent back for a rewrite, and the fix is sent", async () => {
  const model = scripted("Biryani is Rs 400", "Biryani is Rs 450");
  const res = await runGuardedTurn({ ...base, model });
  assert.equal(res.action, "send");
  if (res.action === "send") {
    assert.equal(res.text, "Biryani is Rs 450");
    assert.equal(res.usage.inputTokens, 20); // both attempts are billed
  }
  // The second attempt was told what was wrong.
  const secondPrompt = JSON.stringify(model.doGenerateCalls[1]!.prompt);
  assert.match(secondPrompt, /Correction needed/);
  assert.match(secondPrompt, /Rs 400/);
});

test("two bad replies in a row fail instead of reaching the customer", async () => {
  const res = await runGuardedTurn({ ...base, model: scripted("Rs 400", "Rs 350 only") });
  assert.equal(res.action, "failed");
  if (res.action === "failed" && res.reason === "guardrail") {
    assert.match(res.problems[0]!, /Rs 350/);
  }
});

test("a price returned by a tool this turn is allowed", async () => {
  let call = 0;
  const lookup = tool({
    description: "total",
    inputSchema: z.object({}),
    execute: async () => ({ total: "Rs 1,060" }),
  });
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      call += 1;
      if (call === 1) {
        return {
          content: [
            { type: "tool-call" as const, toolCallId: "a", toolName: "lookup", input: "{}" },
          ],
          finishReason: { unified: "tool-calls", raw: undefined } as const,
          usage,
          warnings: [],
        };
      }
      return say("Total Rs 1,060")();
    },
  });
  const res = await runGuardedTurn({ ...base, model, tools: { lookup } });
  assert.equal(res.action, "send");
});

test("the same total without any tool result is rejected", async () => {
  const res = await runGuardedTurn({ ...base, model: scripted("Total Rs 1,060") });
  assert.equal(res.action, "failed");
});

test("a chat that was with a human gets nothing, and the model is not even called", async () => {
  const model = scripted("hello");
  const res = await runGuardedTurn({ ...base, model, handedOffBeforeTurn: true });
  assert.deepEqual(res, { action: "silent" });
  assert.equal(model.doGenerateCalls.length, 0);
});

test("model failures are passed through for the caller to handle", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("down");
    },
  });
  const res = await runGuardedTurn({ ...base, model });
  assert.equal(res.action, "failed");
  if (res.action === "failed") assert.equal(res.reason, "model_error");
});

test("known amounts come from prices and from amounts written in policies", () => {
  const known = collectKnownAmounts([
    { priceMinor: 45000, description: "Single plate" },
    { priceMinor: null, description: "Delivery fee Rs 150. Free above Rs 2,500." },
    { description: "Open daily" },
  ]);
  assert.deepEqual(
    [...known].sort((a, b) => a - b),
    [15000, 45000, 250000],
  );
});
