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

test("a customer books a haircut through the assistant, end to end", async () => {
  const tomorrow = addDays(localDate(new Date(), KHI), 1);
  const id = await serviceId();
  const model = script(
    call("list_services", {}),
    call("check_slots", { serviceId: id, date: tomorrow }),
    call("create_booking", { serviceId: id, date: tomorrow, time: "10:00" }),
    say("Done! Your haircut is booked for 10:00 tomorrow."),
  );
  const { deps, queued } = setup(model);
  const job = await t.seedInbound("b2", "Haircut tomorrow at 10 please", "923007770002");
  await handleInbound(deps, job);

  // The slot list the model saw really contained the time it then booked.
  assert.ok(JSON.stringify(model.doGenerateCalls[2]!.prompt).includes("10:00"));

  const [booking] = await t.db
    .select()
    .from(bookings)
    .where(eq(bookings.conversationId, job.conversationId));
  assert.ok(booking, "a booking was made");
  assert.equal(booking.status, "pending");
  assert.equal(booking.startsAt.toISOString(), zonedTime(tomorrow, 10 * 60, KHI).toISOString());
  assert.equal(booking.endsAt.getTime() - booking.startsAt.getTime(), 30 * 60_000);
  assert.equal(booking.blockedUntil.getTime() - booking.endsAt.getTime(), 10 * 60_000);

  const reply = (
    await t.db.select().from(messages).where(eq(messages.conversationId, job.conversationId))
  ).find((m) => m.direction === "outbound");
  assert.match(reply?.body ?? "", /booked for 10:00 tomorrow/);
  assert.equal(queued.length, 1);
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
