import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { MockLanguageModelV4 } from "ai/test";
import { createLogger } from "@app/core";
import {
  alerts,
  clients,
  conversations,
  DEMO_KNOWLEDGE,
  handoffs,
  importKnowledge,
  knowledgeItems,
  messages,
  orders,
  usageEvents,
  withTenant,
} from "@app/db";
import type { InboundJob, OutboundJob } from "@app/db";
import { RecordingAlertNotifier } from "../alerts.ts";
import { handleInbound, type HandlerDeps } from "../handler.ts";
import { setupTestDb } from "../test-helpers.ts";

const t = setupTestDb("flow");
const log = createLogger({ service: "test", level: "silent" });

// Open all day, so the tests do not depend on the time they run at.
const ALWAYS_OPEN = Object.fromEntries(
  ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, ["00:00", "24:00"]]),
);

before(async () => {
  await t.create();
  const knowledge = DEMO_KNOWLEDGE.map((k) =>
    k.kind === "hours" ? { ...k, data: { week: ALWAYS_OPEN } } : k,
  );
  const { clientId } = t.tenant;
  await withTenant(t.db, clientId, (tx) => importKnowledge(tx, clientId, knowledge));
});
after(() => t.destroy());

// ---------------------------------------------------------------- scripted models

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined },
};
type Step = () => Promise<{
  content: (
    | { type: "text"; text: string }
    | { type: "tool-call"; toolCallId: string; toolName: string; input: string }
  )[];
  finishReason: { unified: "stop" | "tool-calls"; raw: undefined };
  usage: typeof usage;
  warnings: never[];
}>;

const say =
  (text: string): Step =>
  async () => ({
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: undefined },
    usage,
    warnings: [],
  });

let callNo = 0;
const call =
  (toolName: string, input: () => object | Promise<object>): Step =>
  async () => ({
    content: [
      {
        type: "tool-call",
        toolCallId: `call-${(callNo += 1)}`,
        toolName,
        input: JSON.stringify(await input()),
      },
    ],
    finishReason: { unified: "tool-calls", raw: undefined },
    usage,
    warnings: [],
  });

/** A model that plays the given steps in order, one per model call. */
const script = (...steps: Step[]) => {
  let i = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => steps[Math.min(i++, steps.length - 1)]!(),
  });
};

const broken = () =>
  new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("provider down");
    },
  });

// ---------------------------------------------------------------- helpers

function setup(model: MockLanguageModelV4, extra: Partial<HandlerDeps> = {}) {
  const queued: OutboundJob[] = [];
  const notifier = new RecordingAlertNotifier();
  const deps: HandlerDeps = {
    db: t.db,
    log,
    enqueueOutbound: async (j) => void queued.push(j),
    notifier,
    ai: { model },
    ...extra,
  };
  return { deps, queued, notifier };
}

const outbound = async (conversationId: string) =>
  (await t.db.select().from(messages).where(eq(messages.conversationId, conversationId)))
    .filter((m) => m.direction === "outbound")
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

const stateOf = async (conversationId: string) =>
  (await t.db.select().from(conversations).where(eq(conversations.id, conversationId)))[0]!;

const itemId = async (name: string) =>
  (
    await t.db
      .select()
      .from(knowledgeItems)
      .where(and(eq(knowledgeItems.clientId, t.tenant.clientId), eq(knowledgeItems.name, name)))
  )[0]!.id;

const usageRows = async () =>
  (await t.db.select().from(usageEvents).where(eq(usageEvents.clientId, t.tenant.clientId))).length;

const promptText = (model: MockLanguageModelV4, n = 0) =>
  JSON.stringify(model.doGenerateCalls[n]!.prompt);

// ---------------------------------------------------------------- tests

test("a restaurant's assistant is not offered booking tools or booking rules", async () => {
  const model = script(say("Chicken Biryani Rs 450 ki hai."));
  const { deps } = setup(model);
  await handleInbound(deps, await t.seedInbound("nb1", "biryani kitne ki hai", "923007770099"));
  const names = (model.doGenerateCalls[0]!.tools ?? []).map((tool) => tool.name);
  assert.ok(names.includes("search_menu"));
  assert.ok(!names.some((n) => ["list_services", "check_slots", "create_booking"].includes(n)));
  assert.ok(!promptText(model).includes("check_slots"));
});

test("the AI answers a question, and the turn's usage is recorded", async () => {
  const model = script(say("Chicken Biryani Rs 450 ki hai."));
  const { deps, queued } = setup(model);
  const job = await t.seedInbound("q1", "biryani kitne ki hai?", "923009990001");
  const before = await usageRows();

  await handleInbound(deps, job);

  const [reply] = await outbound(job.conversationId);
  assert.equal(reply!.body, "Chicken Biryani Rs 450 ki hai.");
  assert.equal(reply!.type, "text");
  assert.equal(queued.length, 1);
  assert.equal((await usageRows()) - before, 2); // input and output events

  const prompt = promptText(model);
  assert.match(prompt, /Chicken Biryani/); // the menu is in the prompt
  assert.match(prompt, /Business status: OPEN now/);
  assert.match(prompt, /biryani kitne ki hai\?/);
});

test("a whole order: items, summary with buttons, then a tap on Confirm places it", async () => {
  const from = "923009990002";
  const biryani = await itemId("Chicken Biryani");

  // Turn 1: the customer asks for two biryani.
  const model1 = script(
    call("update_order_draft", () => ({ changes: [{ action: "add", itemId: biryani, qty: 2 }] })),
    call("request_confirmation", () => ({})),
    say("2 x Chicken Biryani = Rs 900. Confirm karein?"),
  );
  const one = await t.seedInbound("o1", "2 chicken biryani chahiye", from);
  await handleInbound(setup(model1).deps, one);

  const [summary] = await outbound(one.conversationId);
  assert.equal(summary!.type, "interactive"); // Confirm / Change / Cancel buttons
  assert.match(summary!.body!, /Rs 900/);
  assert.match(summary!.body!, /1\. Haan, confirm/);
  assert.equal((await stateOf(one.conversationId)).state, "awaiting_confirmation");
  assert.equal(
    (await t.db.select().from(orders).where(eq(orders.conversationId, one.conversationId))).length,
    0,
  );

  // Turn 2: the customer taps the Confirm button.
  const model2 = script(
    call("confirm_order", () => ({})),
    say("Order confirm ho gaya. Total Rs 900."),
  );
  const two = await t.seedInbound("o2", "Haan, confirm", from, "interactive");
  await handleInbound(setup(model2).deps, two);

  const placed = await t.db
    .select()
    .from(orders)
    .where(eq(orders.conversationId, one.conversationId));
  assert.equal(placed.length, 1);
  assert.equal(placed[0]!.totalMinor, 90000);
  assert.equal((await stateOf(one.conversationId)).state, "confirmed");
  assert.equal((await outbound(one.conversationId)).length, 2);
});

test("a message flood is dropped: no reply, and the model is never called", async () => {
  const model = script(say("should not be sent"));
  const { deps, queued } = setup(model, {
    ai: { model, limits: { messagesPerMinute: 3, messagesPerHour: 100, botRepliesPerDay: 60 } },
  });
  const from = "923009990003";
  let last!: InboundJob;
  for (let i = 1; i <= 5; i++) last = await t.seedInbound(`fl${i}`, `msg ${i}`, from);

  await handleInbound(deps, last);

  assert.equal(queued.length, 0);
  assert.equal(model.doGenerateCalls.length, 0);
});

test("when the daily budget is used up: a notice and an alert, with no model call", async () => {
  const model = script(say("should not be sent"));
  const { deps, queued } = setup(model);
  const { clientId } = t.tenant;
  await t.db.update(clients).set({ dailyCostCeilingMinor: 1 }).where(eq(clients.id, clientId)); // 1 cent
  await t.db
    .insert(usageEvents)
    .values({ clientId, kind: "llm_input_tokens", quantity: 1, costMicros: 50_000 });

  const job = await t.seedInbound("c1", "total kitna hua?", "923009990004");
  await handleInbound(deps, job); // does not throw: retrying cannot help until tomorrow

  const [notice] = await outbound(job.conversationId);
  assert.equal(notice!.type, "notice");
  assert.match(notice!.body!, /Humein thori der/);
  assert.equal(model.doGenerateCalls.length, 0);
  assert.equal(queued.length, 1);
  const raised = await t.db.select().from(alerts).where(eq(alerts.clientId, clientId));
  assert.ok(raised.some((a) => a.kind === "cost_ceiling"));

  await t.db.update(clients).set({ dailyCostCeilingMinor: null }).where(eq(clients.id, clientId));
});

test("close to the daily budget: customers are still answered, and the operator is warned once a day", async () => {
  const { clientId } = t.tenant;
  // Set the limit so that what has been spent so far today is about 85% of it.
  const spentSoFar = (
    await t.db.select().from(usageEvents).where(eq(usageEvents.clientId, clientId))
  ).reduce((sum, u) => sum + (u.costMicros ?? 0), 0);
  const cents = Math.round(spentSoFar / 0.85 / 10_000);
  assert.ok(cents >= 1);
  await t.db.update(clients).set({ dailyCostCeilingMinor: cents }).where(eq(clients.id, clientId));
  const warnings = async () =>
    (await t.db.select().from(alerts).where(eq(alerts.clientId, clientId))).filter(
      (a) => a.kind === "cost_warning",
    );
  const before = (await warnings()).length;

  const firstModel = script(say("Chicken Biryani Rs 450 ki hai."));
  const first = setup(firstModel);
  const job = await t.seedInbound("nc1", "biryani kitne ki hai?", "923009990021");
  await handleInbound(first.deps, job);

  // The customer got a real answer, not a "we will reply soon" notice.
  const [reply] = await outbound(job.conversationId);
  assert.equal(reply!.type, "text");
  assert.match(reply!.body!, /450/);
  assert.equal(firstModel.doGenerateCalls.length, 1);

  // The operator was warned, once, with the numbers.
  const raised = await warnings();
  assert.equal(raised.length, before + 1);
  assert.match(raised.at(-1)!.message, /used \d+% of its daily AI limit/);
  assert.deepEqual(
    first.notifier.sent.map((s) => s.kind),
    ["cost_warning"],
  );

  // A second customer the same day is answered too, and nobody is warned again.
  const second = setup(script(say("Naan Rs 50 ka hai.")));
  const job2 = await t.seedInbound("nc2", "naan kitne ka hai?", "923009990022");
  await handleInbound(second.deps, job2);
  assert.equal((await outbound(job2.conversationId))[0]!.type, "text");
  assert.equal((await warnings()).length, before + 1);
  assert.deepEqual(second.notifier.sent, []);

  await t.db.update(clients).set({ dailyCostCeilingMinor: null }).where(eq(clients.id, clientId));
});

test("well under the daily budget nobody is warned", async () => {
  const { clientId } = t.tenant;
  const spentSoFar = (
    await t.db.select().from(usageEvents).where(eq(usageEvents.clientId, clientId))
  ).reduce((sum, u) => sum + (u.costMicros ?? 0), 0);
  // Spent so far is about 30% of the limit.
  await t.db
    .update(clients)
    .set({ dailyCostCeilingMinor: Math.ceil(spentSoFar / 0.3 / 10_000) })
    .where(eq(clients.id, clientId));
  const before = (await t.db.select().from(alerts).where(eq(alerts.clientId, clientId))).length;

  const run_ = setup(script(say("Chicken Biryani Rs 450 ki hai.")));
  await handleInbound(
    run_.deps,
    await t.seedInbound("nc3", "biryani kitne ki hai?", "923009990023"),
  );

  assert.equal(
    (await t.db.select().from(alerts).where(eq(alerts.clientId, clientId))).length,
    before,
  );
  assert.deepEqual(run_.notifier.sent, []);
  await t.db.update(clients).set({ dailyCostCeilingMinor: null }).where(eq(clients.id, clientId));
});

test("a provider outage sends a notice and retries; when it recovers the customer is answered", async () => {
  const from = "923009990005";
  const job = await t.seedInbound("d1", "biryani kitne ki hai?", from);

  const down = setup(broken(), { ai: { model: broken(), fallbackModel: broken() } });
  await assert.rejects(handleInbound(down.deps, job), /will retry/);

  const [notice] = await outbound(job.conversationId);
  assert.equal(notice!.type, "notice");
  const raised = await t.db.select().from(alerts).where(eq(alerts.clientId, t.tenant.clientId));
  assert.ok(raised.some((a) => a.kind === "ai_down"));

  // The queue retries the job and the provider is back: the question is still answered.
  const up = setup(script(say("Chicken Biryani Rs 450 ki hai.")));
  await handleInbound(up.deps, job);
  const replies = await outbound(job.conversationId);
  assert.equal(replies.length, 2);
  assert.equal(replies[1]!.body, "Chicken Biryani Rs 450 ki hai.");
  assert.equal(up.queued.length, 1);
});

test("a fallback model takes over silently when the main one fails", async () => {
  const main = broken();
  const fallback = script(say("Naan Rs 40 ka hai."));
  const { deps } = setup(main, { ai: { model: main, fallbackModel: fallback } });
  const job = await t.seedInbound("fb1", "naan kitne ka hai", "923009990006");

  await handleInbound(deps, job);

  const [reply] = await outbound(job.conversationId);
  assert.equal(reply!.body, "Naan Rs 40 ka hai.");
  assert.equal(reply!.type, "text");
});

test("if the customer writes again during the AI turn, the stale reply is dropped", async () => {
  const from = "923009990007";
  const first = await t.seedInbound("s1", "ek biryani", from);
  let second!: InboundJob;
  const slow = script(async () => {
    // While the model "thinks", the customer sends another message.
    second = await t.seedInbound("s2", "aur ek naan", from);
    return say("Ek biryani Rs 450.")();
  });

  const a = setup(slow);
  await handleInbound(a.deps, first);
  assert.equal((await outbound(first.conversationId)).length, 0);
  assert.equal(a.queued.length, 0);

  // The newer message's job answers both messages together.
  const model = script(say("Biryani Rs 450 aur naan Rs 40."));
  const b = setup(model);
  await handleInbound(b.deps, second);
  const replies = await outbound(first.conversationId);
  assert.equal(replies.length, 1);
  assert.match(promptText(model), /ek biryani\\naur ek naan/);
});

test("a handoff during the turn still sends the reply, then the bot goes quiet", async () => {
  const model = script(
    call("handoff_to_human", () => ({ reason: "other", note: "Customer wants a custom cake" })),
    say("Owner jald aap se rabta karenge."),
  );
  const { deps } = setup(model);
  const job = await t.seedInbound("h1", "mujhe custom cake chahiye", "923009990008");

  await handleInbound(deps, job);

  assert.equal((await stateOf(job.conversationId)).state, "handed_off");
  const [h] = await t.db
    .select()
    .from(handoffs)
    .where(eq(handoffs.conversationId, job.conversationId));
  assert.equal(h!.note, "Customer wants a custom cake");
  const [reply] = await outbound(job.conversationId);
  assert.equal(reply!.body, "Owner jald aap se rabta karenge.");

  // Later messages get nothing.
  const later = await t.seedInbound("h2", "hello?", "923009990008");
  const quiet = script(say("should not be sent"));
  await handleInbound(setup(quiet).deps, later);
  assert.equal(quiet.doGenerateCalls.length, 0);
  assert.equal((await outbound(job.conversationId)).length, 1);
});

test("a reply with an invented price is never sent: the chat goes to the owner", async () => {
  const model = script(say("Biryani sirf Rs 400 mein!"), say("Aaj ka offer Rs 350."));
  const { deps } = setup(model);
  const job = await t.seedInbound("g1", "biryani kitne ki hai?", "923009990009");
  const before = await usageRows();

  await handleInbound(deps, job);

  const [conv] = [await stateOf(job.conversationId)];
  assert.equal(conv!.state, "handed_off");
  const sent = await outbound(job.conversationId);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0]!.body!, /400|350/);
  assert.match(sent[0]!.body!, /Aap ka paigham/); // the "passed to the owner" notice
  assert.equal((await usageRows()) - before, 2); // both attempts were billed
});

test("a voice note gets a polite text-only reply, with no AI call", async () => {
  const model = script(say("should not be sent"));
  const { deps } = setup(model);
  const job = await t.seedInbound("v1", "", "923009990010", "audio");

  await handleInbound(deps, job);

  const [reply] = await outbound(job.conversationId);
  assert.match(reply!.body!, /sirf likhe hue/);
  assert.equal(model.doGenerateCalls.length, 0);
});

test("a paused client gets no replies at all", async () => {
  const { clientId } = t.tenant;
  await t.db.update(clients).set({ status: "paused" }).where(eq(clients.id, clientId));
  const model = script(say("should not be sent"));
  const { deps, queued } = setup(model);
  const job = await t.seedInbound("p1", "hello", "923009990011");

  await handleInbound(deps, job);

  assert.equal(queued.length, 0);
  assert.equal(model.doGenerateCalls.length, 0);
  await t.db.update(clients).set({ status: "active" }).where(eq(clients.id, clientId));
});

test("a complaint still goes straight to the owner, before any AI", async () => {
  const model = script(say("should not be sent"));
  const { deps } = setup(model);
  const job = await t.seedInbound("k1", "khana kharab tha, refund chahiye", "923009990012");

  await handleInbound(deps, job);

  assert.equal((await stateOf(job.conversationId)).state, "handed_off");
  assert.equal(model.doGenerateCalls.length, 0);
});
