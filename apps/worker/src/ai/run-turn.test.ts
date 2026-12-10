import { test } from "node:test";
import assert from "node:assert/strict";
import { tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { runAiTurn } from "./run-turn.ts";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
const stop = { unified: "stop", raw: undefined } as const;
const toolCalls = { unified: "tool-calls", raw: undefined } as const;

const textReply = (text: string) => async () => ({
  content: [{ type: "text" as const, text }],
  finishReason: stop,
  usage,
  warnings: [],
});

const callTool =
  (toolName: string, input: object, id = "c1") =>
  async () => ({
    content: [
      { type: "tool-call" as const, toolCallId: id, toolName, input: JSON.stringify(input) },
    ],
    finishReason: toolCalls,
    usage,
    warnings: [],
  });

const base = {
  staticBlock: "STATIC",
  dynamicBlock: "DYNAMIC",
  history: [{ role: "user" as const, content: "hello" }],
};

test("returns the model's reply with usage", async () => {
  const model = new MockLanguageModelV4({ doGenerate: textReply("Salam! Kya chahiye?") });
  const res = await runAiTurn({ ...base, model });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.text, "Salam! Kya chahiye?");
    assert.equal(res.usedFallback, false);
    assert.deepEqual(res.usage, { inputTokens: 10, outputTokens: 5 });
  }
});

test("sends the static block first, then the dynamic block, then the chat", async () => {
  const model = new MockLanguageModelV4({ doGenerate: textReply("ok") });
  await runAiTurn({ ...base, model });
  const prompt = model.doGenerateCalls[0]!.prompt;
  assert.equal(prompt[0]!.role, "system");
  assert.equal(prompt[0]!.content, "STATIC");
  assert.equal(prompt[1]!.role, "system");
  assert.equal(prompt[1]!.content, "DYNAMIC");
  assert.equal(prompt[2]!.role, "user");
});

test("runs a tool, then answers using the result", async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      calls += 1;
      return calls === 1
        ? await callTool("lookup", { q: "biryani" })()
        : await textReply("Biryani is Rs 450")();
    },
  });
  const lookup = tool({
    description: "find an item",
    inputSchema: z.object({ q: z.string() }),
    execute: async ({ q }) => ({ name: q, priceMinor: 45000 }),
  });
  const res = await runAiTurn({ ...base, model, tools: { lookup } });
  assert.equal(res.ok && res.text, "Biryani is Rs 450");
  assert.equal(res.ok && res.steps, 2);
  assert.equal(calls, 2);
});

test("a model that keeps calling tools is stopped at the step cap", async () => {
  const model = new MockLanguageModelV4({ doGenerate: callTool("lookup", { q: "x" }) });
  const lookup = tool({
    description: "find an item",
    inputSchema: z.object({ q: z.string() }),
    execute: async () => ({}),
  });
  const res = await runAiTurn({ ...base, model, tools: { lookup }, maxSteps: 3 });
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reason, "step_limit");
  assert.equal(model.doGenerateCalls.length, 3);
});

test("falls back to the second model when the first throws", async () => {
  const primary = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("provider down");
    },
  });
  const fallback = new MockLanguageModelV4({ doGenerate: textReply("from fallback") });
  const res = await runAiTurn({ ...base, model: primary, fallbackModel: fallback });
  assert.equal(res.ok && res.text, "from fallback");
  assert.equal(res.ok && res.usedFallback, true);
});

test("falls back when the first model returns nothing", async () => {
  const primary = new MockLanguageModelV4({ doGenerate: textReply("   ") });
  const fallback = new MockLanguageModelV4({ doGenerate: textReply("real answer") });
  const res = await runAiTurn({ ...base, model: primary, fallbackModel: fallback });
  assert.equal(res.ok && res.text, "real answer");
});

test("reports a failure instead of throwing when every model fails", async () => {
  const failing = () =>
    new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error("down");
      },
    });
  const noFallback = await runAiTurn({ ...base, model: failing() });
  assert.equal(noFallback.ok, false);
  if (!noFallback.ok) assert.equal(noFallback.reason, "model_error");

  const both = await runAiTurn({ ...base, model: failing(), fallbackModel: failing() });
  assert.equal(both.ok, false);
  if (!both.ok) {
    assert.equal(both.reason, "model_error");
    assert.equal(both.usedFallback, true);
  }
});
