import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createLogger } from "@app/core";
import {
  alerts,
  claimPendingInbound,
  conversations,
  handoffs,
  messages,
  withTenant,
} from "@app/db";
import type { OutboundJob } from "@app/db";
import { RecordingAlertNotifier } from "../alerts.ts";
import { setupTestDb } from "../test-helpers.ts";
import { handleAiFailure, type FailureDeps } from "./failure.ts";

const t = setupTestDb("failure");
const log = createLogger({ service: "test", level: "silent" });

before(() => t.create());
after(() => t.destroy());

function setup() {
  const queued: OutboundJob[] = [];
  const notifier = new RecordingAlertNotifier();
  const deps: FailureDeps = {
    db: t.db,
    log,
    notifier,
    enqueueOutbound: async (j) => void queued.push(j),
  };
  return { deps, queued, notifier };
}

const outbound = async (conversationId: string) =>
  (await t.db.select().from(messages).where(eq(messages.conversationId, conversationId))).filter(
    (m) => m.direction === "outbound",
  );

const fail = (
  deps: FailureDeps,
  job: { clientId: string; conversationId: string },
  cause: Parameters<typeof handleAiFailure>[1]["cause"],
  customerText = "biryani kitne ki hai",
) =>
  handleAiFailure(deps, {
    clientId: job.clientId,
    conversationId: job.conversationId,
    customerText,
    defaultLanguage: "ur",
    cause,
  });

test("AI down: one holding notice, one owner alert, and the job is worth retrying", async () => {
  const { deps, queued, notifier } = setup();
  const job = await t.seedInbound("f1", "biryani kitne ki hai", "923008880001");
  const res = await fail(deps, job, "model_error");

  assert.deepEqual(res, {
    action: "holding_notice",
    noticeQueued: true,
    alertRaised: true,
    retry: true,
  });
  const [notice] = await outbound(job.conversationId);
  assert.equal(notice!.type, "notice");
  assert.match(notice!.body!, /Humein thori der/);
  assert.equal(queued.length, 1);

  assert.equal(notifier.sent.length, 1);
  assert.equal(notifier.sent[0]!.kind, "ai_down");
  const rows = await t.db.select().from(alerts).where(eq(alerts.clientId, job.clientId));
  assert.equal(rows.filter((r) => r.kind === "ai_down").length, 1);
});

test("the same outage does not spam the customer or the owner", async () => {
  const { deps, queued, notifier } = setup();
  const job = await t.seedInbound("f2", "hello", "923008880002");
  await fail(deps, job, "model_error", "hello");
  const second = await fail(deps, job, "model_error", "hello");

  assert.equal(second.noticeQueued, false);
  assert.equal(second.alertRaised, false);
  assert.equal(second.retry, true);
  assert.equal(queued.length, 1);
  assert.equal(notifier.sent.length, 0); // an earlier test already alerted this client
  assert.equal((await outbound(job.conversationId)).length, 1);
});

test("another customer in the same outage gets a notice, but no second alert", async () => {
  const { deps, queued, notifier } = setup();
  const other = await t.seedInbound("f3", "menu please", "923008880003");
  const res = await fail(deps, other, "model_error", "menu please");
  assert.equal(res.noticeQueued, true);
  assert.match((await outbound(other.conversationId))[0]!.body!, /reply soon/);
  assert.equal(res.alertRaised, false);
  assert.equal(queued.length, 1);
  assert.equal(notifier.sent.length, 0);
});

test("after the cooldown, the customer is told again", async () => {
  const { deps } = setup();
  const job = await t.seedInbound("f4", "hello", "923008880004");
  await fail(deps, job, "empty_reply", "hello");
  const later = { ...deps, now: () => new Date(Date.now() + 11 * 60_000) };
  const res = await fail(later, job, "empty_reply", "hello");
  assert.equal(res.noticeQueued, true);
  assert.equal((await outbound(job.conversationId)).length, 2);
});

test("the holding notice does not count as an answer: the question is still pending", async () => {
  const { deps } = setup();
  const job = await t.seedInbound("f5", "kya menu hai", "923008880005");
  await fail(deps, job, "step_limit");
  const claim = await withTenant(t.db, job.clientId, (tx) =>
    claimPendingInbound(tx, job.conversationId, job.messageId),
  );
  assert.equal(claim.action, "reply");
});

test("budget used up: notice and a budget alert, but no point retrying", async () => {
  const { deps } = setup();
  const job = await t.seedInbound("f6", "price?", "923008880006");
  const res = await fail(deps, job, "cost_ceiling", "price?");
  assert.equal(res.retry, false);
  assert.equal(res.noticeQueued, true);
  assert.equal(res.alertRaised, true);
  const rows = await t.db.select().from(alerts).where(eq(alerts.clientId, job.clientId));
  assert.ok(rows.some((r) => r.kind === "cost_ceiling" && /budget/.test(r.message)));
});

test("an unsafe reply hands the chat to the owner instead of guessing", async () => {
  const { deps, queued, notifier } = setup();
  const job = await t.seedInbound("f7", "total kitna hua", "923008880007");
  const res = await fail(deps, job, "guardrail", "total kitna hua");

  assert.deepEqual(res, {
    action: "handed_off",
    noticeQueued: true,
    alertRaised: false,
    retry: false,
  });
  const [conv] = await t.db
    .select()
    .from(conversations)
    .where(eq(conversations.id, job.conversationId));
  assert.equal(conv!.state, "handed_off");
  const [h] = await t.db.select().from(handoffs).where(eq(handoffs.conversationId, conv!.id));
  assert.equal(h!.reason, "other");
  assert.match((await outbound(conv!.id))[0]!.body!, /Aap ka paigham/);
  assert.equal(queued.length, 1);
  assert.equal(notifier.sent.length, 0);

  const again = await fail(deps, job, "guardrail", "total kitna hua");
  assert.equal(again.noticeQueued, false); // already handed off: no second notice
});

test("a conversation that ran too long is handed off", async () => {
  const { deps } = setup();
  const job = await t.seedInbound("f8", "hello again", "923008880008");
  const res = await fail(deps, job, "turn_cap", "hello again");
  assert.equal(res.action, "handed_off");
  const [h] = await t.db
    .select()
    .from(handoffs)
    .where(eq(handoffs.conversationId, job.conversationId));
  assert.match(h!.note!, /daily reply limit/);
});
