import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { MockLanguageModelV4 } from "ai/test";
import { addDays, createLogger, localDate, zonedTime } from "@app/core";
import { bookings, importKnowledge, knowledgeItems, messages, withTenant } from "@app/db";
import type { OutboundJob } from "@app/db";
import { RecordingAlertNotifier } from "../alerts.ts";
import { handleInbound, type HandlerDeps } from "../handler.ts";
import { setupTestDb } from "../test-helpers.ts";

const t = setupTestDb("bflow");
const log = createLogger({ service: "test", level: "silent" });
const KHI = "Asia/Karachi"; // the default timezone of a test business
const ALWAYS_OPEN = Object.fromEntries(
  ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, ["00:00", "24:00"]]),
);

before(async () => {
  await t.create();
  const { clientId } = t.tenant;
  await withTenant(t.db, clientId, (tx) =>
    importKnowledge(tx, clientId, [
      { kind: "hours", name: "Opening hours", data: { week: ALWAYS_OPEN } },
      {
        kind: "service",
        name: "Haircut",
        priceMinor: 80000,
        durationMinutes: 30,
        bufferMinutes: 10,
      },
    ]),
  );
});
after(() => t.destroy());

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
  (toolName: string, input: object): Step =>
  async () => ({
    content: [
      {
        type: "tool-call",
        toolCallId: `bcall-${(callNo += 1)}`,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: "tool-calls", raw: undefined },
    usage,
    warnings: [],
  });
const script = (...steps: Step[]) => {
  let i = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => steps[Math.min(i++, steps.length - 1)]!(),
  });
};

const serviceId = async () =>
  (
    await t.db
      .select()
      .from(knowledgeItems)
      .where(
        and(eq(knowledgeItems.clientId, t.tenant.clientId), eq(knowledgeItems.name, "Haircut")),
      )
  )[0]!.id;

function setup(model: MockLanguageModelV4) {
  const queued: OutboundJob[] = [];
  const deps: HandlerDeps = {
    db: t.db,
    log,
    enqueueOutbound: async (j) => void queued.push(j),
    notifier: new RecordingAlertNotifier(),
    ai: { model },
  };
  return { deps, queued };
}

test("a salon's assistant is offered the booking tools and the booking rules", async () => {
  const model = script(say("Sure, what day suits you?"));
  const { deps } = setup(model);
  await handleInbound(deps, await t.seedInbound("b1", "I want a haircut", "923007770001"));

  const first = model.doGenerateCalls[0]!;
  const names = (first.tools ?? []).map((tool) => tool.name);
  for (const expected of ["list_services", "check_slots", "create_booking", "search_menu"]) {
    assert.ok(names.includes(expected), `${expected} in ${names.join(", ")}`);
  }
  assert.ok(JSON.stringify(first.prompt).includes("Offer only times that check_slots returned"));
});

test("a customer holds a haircut through the assistant, then confirms it with a yes", async () => {
  const tomorrow = addDays(localDate(new Date(), KHI), 1);
  const id = await serviceId();
  const from = "923007770002";

  // Turn 1: the model finds a time and holds it, then asks the customer to confirm.
  const first = script(
    call("list_services", {}),
    call("check_slots", { serviceId: id, date: tomorrow }),
    call("create_booking", { serviceId: id, date: tomorrow, time: "10:00" }),
    say("Haircut tomorrow at 10:00, Rs 800. Shall I confirm?"),
  );
  const job = await t.seedInbound("b2", "Haircut tomorrow at 10 please", from);
  await handleInbound(setup(first).deps, job);

  // The slot list the model saw really contained the time it then held.
  assert.ok(JSON.stringify(first.doGenerateCalls[2]!.prompt).includes("10:00"));
  const [held] = await t.db
    .select()
    .from(bookings)
    .where(eq(bookings.conversationId, job.conversationId));
  assert.ok(held, "a hold was made");
  assert.equal(held.status, "pending");
  assert.equal(held.startsAt.toISOString(), zonedTime(tomorrow, 10 * 60, KHI).toISOString());
  assert.equal(held.endsAt.getTime() - held.startsAt.getTime(), 30 * 60_000);
  assert.equal(held.blockedUntil.getTime() - held.endsAt.getTime(), 10 * 60_000);

  // The summary went out with Confirm / Change time / Cancel buttons, not as plain text.
  const summary = (
    await t.db.select().from(messages).where(eq(messages.conversationId, job.conversationId))
  ).find((m) => m.direction === "outbound");
  assert.equal(summary?.type, "interactive");
  const buttons = (summary?.raw as { buttons?: { id: string; title: string }[] } | null)?.buttons;
  assert.deepEqual(
    buttons?.map((b) => b.title),
    ["Yes, confirm", "Change time", "Cancel"],
  );

  // Turn 2: the customer taps Confirm. The model is told a hold is waiting, and confirms it.
  const second = script(
    call("confirm_booking", { bookingId: held.id }),
    say("Confirmed! See you tomorrow at 10:00."),
  );
  const { deps, queued } = setup(second);
  await handleInbound(deps, await t.seedInbound("b2b", "Yes, confirm", from));

  const prompt = JSON.stringify(second.doGenerateCalls[0]!.prompt);
  assert.ok(prompt.includes("waiting for the customer's explicit yes"));
  assert.ok(prompt.includes(held.id));
  const [confirmed] = await t.db.select().from(bookings).where(eq(bookings.id, held.id));
  assert.equal(confirmed!.status, "confirmed");
  assert.equal(queued.length, 1);
});

test("the model cannot confirm a booking on its own: with no yes from the customer it stays held", async () => {
  const tomorrow = addDays(localDate(new Date(), KHI), 1);
  const id = await serviceId();
  const from = "923007770004";
  const model = script(
    call("create_booking", { serviceId: id, date: tomorrow, time: "15:00" }),
    // The model jumps straight to confirming, in the same turn, before the customer has seen anything.
    call("confirm_booking", { bookingId: "00000000-0000-4000-8000-000000000000" }),
    say("I have booked you in."),
  );
  const job = await t.seedInbound("b4", "Haircut tomorrow at 3pm", from);
  await handleInbound(setup(model).deps, job);

  const [held] = await t.db
    .select()
    .from(bookings)
    .where(eq(bookings.conversationId, job.conversationId));
  assert.equal(held!.status, "pending");
  // Try again with the real id: the customer still has not answered anything after a summary.
  const retry = script(call("confirm_booking", { bookingId: held!.id }), say("ok"));
  await handleInbound(setup(retry).deps, await t.seedInbound("b4b", "hmm ok", from));
  const [still] = await t.db.select().from(bookings).where(eq(bookings.id, held!.id));
  assert.equal(still!.status, "pending");
  assert.ok(JSON.stringify(retry.doGenerateCalls[1]!.prompt).includes("explicit yes"));
});

test("a second customer asking for the same time is told it is gone and nothing is double booked", async () => {
  const tomorrow = addDays(localDate(new Date(), KHI), 1);
  const id = await serviceId();
  const model = script(
    call("create_booking", { serviceId: id, date: tomorrow, time: "10:00" }),
    say("Sorry, that time was just taken. Would 11:00 suit you?"),
  );
  const { deps } = setup(model);
  const job = await t.seedInbound("b3", "Haircut tomorrow at 10", "923007770003");
  await handleInbound(deps, job);

  // The tool refused, and said why, to the model.
  assert.ok(JSON.stringify(model.doGenerateCalls[1]!.prompt).includes("not available"));
  const atTen = await t.db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.clientId, t.tenant.clientId),
        eq(bookings.startsAt, zonedTime(tomorrow, 10 * 60, KHI)),
      ),
    );
  assert.equal(atTen.length, 1);
});
