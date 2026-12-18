import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { FakeWhatsAppClient, WhatsAppSendError, createLogger } from "@app/core";
import type { SendResult, SendTemplateInput, WhatsAppClient } from "@app/core";
import {
  MAX_NOTIFICATION_ATTEMPTS,
  clients,
  conversations,
  handOffConversation,
  orderItems,
  orders,
  ownerNotifications,
  queueOwnerNotification,
  withTenant,
} from "@app/db";
import { sendDueOwnerAlerts, sendOwnerAlert } from "./owner-alerts.ts";
import { setupTestDb } from "./test-helpers.ts";

const t = setupTestDb("ownal");
const log = createLogger({ service: "test", level: "silent" });
const NOW = new Date("2026-12-10T10:00:00Z");
let n = 0;

before(() => t.create());
after(() => t.destroy());

const deps = (whatsapp: WhatsAppClient, now = NOW) => ({ db: t.db, whatsapp, log, now: () => now });

/** Sets what Settings would have stored for this business. */
async function configure(
  alerts: Record<string, unknown> | null,
  defaultLanguage = "en",
): Promise<void> {
  await t.db
    .update(clients)
    .set({ settings: alerts ? { alerts } : {}, defaultLanguage })
    .where(eq(clients.id, t.tenant.clientId));
}

/** A chat from a new customer, so each test has its own. */
async function chat() {
  n += 1;
  const from = `92300${String(1000000 + n)}`;
  const job = await t.seedInbound(`a${n}`, "hello", from);
  return { conversationId: job.conversationId, from };
}

const notificationOf = async (refId: string) =>
  (await t.db.select().from(ownerNotifications).where(eq(ownerNotifications.refId, refId)))[0]!;

/** A handoff for a fresh chat, with its alert queued by the real handoff code. */
async function handoff(reason: "complaint" | "refund" = "complaint") {
  const { conversationId, from } = await chat();
  const { handoffId } = await withTenant(t.db, t.tenant.clientId, (tx) =>
    handOffConversation(tx, conversationId, reason),
  );
  return {
    handoffId,
    from,
    item: { id: (await notificationOf(handoffId)).id, clientId: t.tenant.clientId },
  };
}

/** A 3-item, Rs 1,200 order for a fresh chat, with its alert queued. */
async function order() {
  const { conversationId, from } = await chat();
  const [conv] = await t.db
    .select()
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  const clientId = t.tenant.clientId;
  const [o] = await t.db
    .insert(orders)
    .values({
      clientId,
      customerId: conv!.customerId,
      conversationId,
      totalMinor: 120000,
      currency: "PKR",
    })
    .returning({ id: orders.id });
  await t.db.insert(orderItems).values([
    { clientId, orderId: o!.id, name: "Biryani", unitPriceMinor: 50000, quantity: 2 },
    { clientId, orderId: o!.id, name: "Raita", unitPriceMinor: 20000, quantity: 1 },
  ]);
  await withTenant(t.db, clientId, (tx) =>
    queueOwnerNotification(tx, { clientId, kind: "new_order", refId: o!.id }),
  );
  return { orderId: o!.id, from, item: { id: (await notificationOf(o!.id)).id, clientId } };
}

const ON = { newOrders: true, handoffs: true, dailySummary: false, phone: "+923331234567" };

test("a handed-off chat queues exactly one alert, even if handed off twice", async () => {
  const { conversationId } = await chat();
  const once = () =>
    withTenant(t.db, t.tenant.clientId, (tx) => handOffConversation(tx, conversationId, "refund"));
  const first = await once();
  await once();
  const rows = await t.db
    .select()
    .from(ownerNotifications)
    .where(eq(ownerNotifications.refId, first.handoffId));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, "handoff");
  assert.equal(rows[0]!.status, "pending");
});

test("outside the 24-hour window an order alert goes as the approved template", async () => {
  await configure(ON);
  const { orderId, item } = await order();
  const whatsapp = new FakeWhatsAppClient();
  assert.equal(await sendOwnerAlert(deps(whatsapp), item), "sent");

  assert.equal(whatsapp.sent.length, 0);
  assert.equal(whatsapp.sentTemplates.length, 1);
  const sent = whatsapp.sentTemplates[0]!;
  assert.equal(sent.name, "owner_new_order");
  assert.equal(sent.language, "en");
  assert.equal(sent.to, "923331234567");
  assert.equal(sent.waPhoneNumberId, t.waPhoneNumberId);
  assert.deepEqual(sent.params.slice(1), ["3", "Rs 1,200"]);
  assert.match(sent.params[0]!, /^\+92300/);

  const row = await notificationOf(orderId);
  assert.equal(row.status, "sent");
  assert.equal(row.detail, "template");
  assert.ok(row.sentAt);
});

test("within 24 hours of the owner messaging the business, the alert is a plain message", async () => {
  const ownerPhone = "+923339990001";
  await configure({ ...ON, phone: ownerPhone });
  await t.seedInbound("owner-hi", "hi", "923339990001"); // the owner writes to the business number
  const { handoffId, item } = await handoff("refund");
  const whatsapp = new FakeWhatsAppClient();

  assert.equal(await sendOwnerAlert(deps(whatsapp, new Date()), item), "sent");
  assert.equal(whatsapp.sentTemplates.length, 0);
  assert.equal(whatsapp.sent.length, 1);
  assert.equal(whatsapp.sent[0]!.to, "923339990001");
  assert.match(whatsapp.sent[0]!.text, /needs a person: a refund request/);
  assert.equal((await notificationOf(handoffId)).detail, "text");
});

test("an Urdu business gets Urdu alerts", async () => {
  await configure(ON, "ur");
  const { item } = await handoff("complaint");
  const whatsapp = new FakeWhatsAppClient();
  await sendOwnerAlert(deps(whatsapp), item);
  const sent = whatsapp.sentTemplates[0]!;
  assert.equal(sent.language, "ur");
  assert.equal(sent.name, "owner_handoff");
  assert.equal(sent.params[1], "شکایت");
  await configure(null); // back to defaults
});

test("nothing is sent when that alert is off or there is no number", async () => {
  const whatsapp = new FakeWhatsAppClient();

  await configure({ ...ON, handoffs: false });
  const off = await handoff();
  assert.equal(await sendOwnerAlert(deps(whatsapp), off.item), "skipped");
  assert.equal((await notificationOf(off.handoffId)).detail, "alerts_off");

  await configure({ ...ON, phone: null });
  const noPhone = await order();
  assert.equal(await sendOwnerAlert(deps(whatsapp), noPhone.item), "skipped");
  assert.equal((await notificationOf(noPhone.orderId)).detail, "no_phone");

  assert.equal(whatsapp.sentTemplates.length + whatsapp.sent.length, 0);
});

test("an alert is never sent twice", async () => {
  await configure(ON);
  const { item } = await handoff();
  const whatsapp = new FakeWhatsAppClient();
  assert.equal(await sendOwnerAlert(deps(whatsapp), item), "sent");
  assert.equal(await sendOwnerAlert(deps(whatsapp), item), "busy");
  assert.equal(whatsapp.sentTemplates.length, 1);
});

const failingWith = (status: number): WhatsAppClient => {
  const fail = async (): Promise<SendResult> => {
    throw new WhatsAppSendError(`fail ${status}`, status);
  };
  return {
    sendText: fail,
    sendInteractive: fail,
    sendTemplate: fail,
    downloadMedia: async () => {
      throw new Error("not used");
    },
  };
};

test("a temporary failure is retried later, with a growing wait, then given up on", async () => {
  await configure(ON);
  const { handoffId, item } = await handoff();
  const whatsapp = failingWith(503);

  assert.equal(await sendOwnerAlert(deps(whatsapp), item), "retry");
  let row = await notificationOf(handoffId);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 1);
  assert.equal(row.nextAttemptAt.getTime(), NOW.getTime() + 30_000);

  assert.equal(await sendOwnerAlert(deps(whatsapp), item), "retry");
  row = await notificationOf(handoffId);
  assert.equal(row.attempts, 2);
  assert.equal(row.nextAttemptAt.getTime(), NOW.getTime() + 60_000);

  for (let i = row.attempts; i < MAX_NOTIFICATION_ATTEMPTS - 1; i++) {
    await sendOwnerAlert(deps(whatsapp), item);
  }
  assert.equal(await sendOwnerAlert(deps(whatsapp), item), "failed");
  row = await notificationOf(handoffId);
  assert.equal(row.status, "failed");
  assert.equal(row.attempts, MAX_NOTIFICATION_ATTEMPTS);
});

test("a refusal from WhatsApp is final, with no retries", async () => {
  await configure(ON);
  const { handoffId, item } = await handoff();
  assert.equal(await sendOwnerAlert(deps(failingWith(400)), item), "failed");
  const row = await notificationOf(handoffId);
  assert.equal(row.status, "failed");
  assert.equal(row.attempts, 1);
  assert.match(row.detail ?? "", /400/);
});

test("a retried alert is picked up once its wait is over, and not before", async () => {
  await configure(ON);
  const { handoffId, item } = await handoff();
  await sendOwnerAlert(deps(failingWith(503)), item);

  const whatsapp = new FakeWhatsAppClient();
  const early = await sendDueOwnerAlerts(deps(whatsapp, new Date(NOW.getTime() + 10_000)));
  assert.equal(early.sent, 0);
  assert.equal((await notificationOf(handoffId)).status, "pending");

  const later = await sendDueOwnerAlerts(deps(whatsapp, new Date(NOW.getTime() + 60_000)));
  assert.ok(later.sent >= 1);
  assert.equal((await notificationOf(handoffId)).status, "sent");
});

test("a deleted order is skipped, not sent as an empty alert", async () => {
  await configure(ON);
  const { orderId, item } = await order();
  await t.db.delete(orders).where(eq(orders.id, orderId));
  const whatsapp = new FakeWhatsAppClient();
  assert.equal(await sendOwnerAlert(deps(whatsapp), item), "skipped");
  assert.equal((await notificationOf(orderId)).detail, "not_found");
  assert.equal(whatsapp.sentTemplates.length, 0);
});

test("template values never carry line breaks, so WhatsApp accepts them", async () => {
  await configure(ON);
  const { conversationId } = await chat();
  await t.db.execute(
    // A customer name with a newline and a long tail.
    (await import("drizzle-orm"))
      .sql`update customers set name = ${"Ali\nKhan   " + "x".repeat(100)} where id = (select customer_id from conversations where id = ${conversationId})`,
  );
  const { handoffId } = await withTenant(t.db, t.tenant.clientId, (tx) =>
    handOffConversation(tx, conversationId, "complaint"),
  );
  const whatsapp = new FakeWhatsAppClient();
  await sendOwnerAlert(deps(whatsapp), {
    id: (await notificationOf(handoffId)).id,
    clientId: t.tenant.clientId,
  });
  const params: SendTemplateInput["params"] = whatsapp.sentTemplates[0]!.params;
  for (const p of params) assert.ok(!/[\n\t]/.test(p) && p.length <= 60, p);
  assert.ok(params[0]!.startsWith("Ali Khan x"));
});
