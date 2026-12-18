import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { FakeWhatsAppClient, createLogger } from "@app/core";
import {
  clients,
  conversations,
  customers,
  dailySummaryRef,
  handoffs,
  messages,
  orders,
  ownerNotifications,
  phoneNumbers,
  queueDueDailySummaries,
  queueOwnerNotification,
  withTenant,
} from "@app/db";
import { sendOwnerAlert } from "./owner-alerts.ts";
import { setupTestDb } from "./test-helpers.ts";

const t = setupTestDb("sum");
const log = createLogger({ service: "test", level: "silent" });
// 9:30 pm on 10 December in Karachi (UTC+5). That local day runs 19:00 UTC on the 9th to 19:00 on the 10th.
const EVENING = new Date("2026-12-10T16:30:00Z");
const ON = { newOrders: true, handoffs: true, dailySummary: true, phone: "+923331234567" };
let n = 0;

before(() => t.create());
after(() => t.destroy());

const deps = (whatsapp: FakeWhatsAppClient, now: Date) => ({
  db: t.db,
  whatsapp,
  log,
  now: () => now,
});

/**
 * A business with a known day: 2 orders today (Rs 900 and Rs 300), 1 cancelled today and 1 from
 * yesterday that must not count, 3 chats that wrote today and 1 that only wrote yesterday, and
 * one chat waiting for a person.
 */
async function busyBusiness(alerts: Record<string, unknown>, language = "en") {
  n += 1;
  const [c] = await t.db
    .insert(clients)
    .values({
      name: "Summary",
      slug: `sum-${t.run}-${n}`,
      businessType: "test",
      timezone: "Asia/Karachi",
      defaultLanguage: language,
      settings: { alerts },
    })
    .returning({ id: clients.id });
  const clientId = c!.id;
  const [phone] = await t.db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-sum-${t.run}-${n}`, displayNumber: "+920000000077" })
    .returning({ id: phoneNumbers.id });

  const chats: { conversationId: string; customerId: string }[] = [];
  const talk = async (writtenAt: string) => {
    const [cust] = await t.db
      .insert(customers)
      .values({ clientId, waId: `9230${t.run.slice(0, 4)}${n}${chats.length}`.slice(0, 15) })
      .returning({ id: customers.id });
    const [conv] = await t.db
      .insert(conversations)
      .values({ clientId, customerId: cust!.id, phoneNumberId: phone!.id })
      .returning({ id: conversations.id });
    await t.db.insert(messages).values({
      clientId,
      conversationId: conv!.id,
      direction: "inbound",
      type: "text",
      body: "hi",
      waMessageId: `wamid.sum.${t.run}.${n}.${chats.length}`,
      createdAt: new Date(writtenAt),
    });
    chats.push({ conversationId: conv!.id, customerId: cust!.id });
    return chats[chats.length - 1]!;
  };
  const a = await talk("2026-12-10T06:00:00Z");
  await talk("2026-12-10T09:00:00Z");
  await talk("2026-12-10T12:00:00Z");
  await talk("2026-12-09T10:00:00Z"); // yesterday only

  const order = (totalMinor: number, createdAt: string, status?: "cancelled") =>
    t.db.insert(orders).values({
      clientId,
      customerId: a.customerId,
      conversationId: a.conversationId,
      totalMinor,
      currency: "PKR",
      createdAt: new Date(createdAt),
      ...(status ? { status } : {}),
    });
  await order(90000, "2026-12-10T05:00:00Z");
  await order(30000, "2026-12-10T12:00:00Z");
  await order(50000, "2026-12-10T08:00:00Z", "cancelled");
  await order(70000, "2026-12-09T10:00:00Z");

  await t.db
    .insert(handoffs)
    .values({ clientId, conversationId: a.conversationId, reason: "complaint" });
  return clientId;
}

const summaryFor = async (clientId: string) =>
  (
    await t.db
      .select()
      .from(ownerNotifications)
      .where(
        and(
          eq(ownerNotifications.clientId, clientId),
          eq(ownerNotifications.kind, "daily_summary"),
        ),
      )
  )[0]!;

/** Queues the day's summary and pins it to the evening it was meant for, like a real run would be. */
async function queueSummary(clientId: string) {
  await queueDueDailySummaries(t.db, { now: EVENING });
  const row = await summaryFor(clientId);
  await t.db
    .update(ownerNotifications)
    .set({ createdAt: EVENING })
    .where(eq(ownerNotifications.id, row.id));
  return { id: row.id, clientId };
}

test("the daily summary reports the day's orders, sales, chats and waiting handoffs", async () => {
  const clientId = await busyBusiness(ON);
  try {
    const item = await queueSummary(clientId);
    const whatsapp = new FakeWhatsAppClient();
    assert.equal(await sendOwnerAlert(deps(whatsapp, EVENING), item), "sent");

    assert.equal(whatsapp.sentTemplates.length, 1);
    const sent = whatsapp.sentTemplates[0]!;
    assert.equal(sent.name, "owner_daily_summary");
    assert.equal(sent.language, "en");
    assert.equal(sent.to, "923331234567");
    // Cancelled and yesterday's orders and the chat that only wrote yesterday are left out.
    assert.deepEqual(sent.params, ["2", "Rs 1,200", "3", "1"]);
    assert.equal((await summaryFor(clientId)).status, "sent");
  } finally {
    await t.db.delete(clients).where(eq(clients.id, clientId));
  }
});

test("a summary sent late, after midnight, still reports the day it is for", async () => {
  const clientId = await busyBusiness(ON, "ur");
  try {
    const item = await queueSummary(clientId);
    const whatsapp = new FakeWhatsAppClient();
    const nextMorning = new Date(EVENING.getTime() + 6 * 3_600_000); // 3:30 am the next day
    assert.equal(await sendOwnerAlert(deps(whatsapp, nextMorning), item), "sent");
    assert.deepEqual(whatsapp.sentTemplates[0]!.params, ["2", "Rs 1,200", "3", "1"]);
    assert.equal(whatsapp.sentTemplates[0]!.language, "ur");
  } finally {
    await t.db.delete(clients).where(eq(clients.id, clientId));
  }
});

test("a summary is not sent when the owner has switched it off or has no number", async () => {
  for (const [alerts, why] of [
    [{ ...ON, dailySummary: false }, "alerts_off"],
    [{ ...ON, phone: null }, "no_phone"],
  ] as const) {
    const clientId = await busyBusiness(alerts);
    try {
      // Queued by hand, as if the owner changed Settings after it was queued.
      await withTenant(t.db, clientId, (tx) =>
        queueOwnerNotification(tx, {
          clientId,
          kind: "daily_summary",
          refId: dailySummaryRef(clientId, "2026-12-10"),
        }),
      );
      const row = await summaryFor(clientId);
      const whatsapp = new FakeWhatsAppClient();
      assert.equal(
        await sendOwnerAlert(deps(whatsapp, EVENING), { id: row.id, clientId }),
        "skipped",
      );
      assert.equal((await summaryFor(clientId)).detail, why);
      assert.equal(whatsapp.sentTemplates.length, 0);
    } finally {
      await t.db.delete(clients).where(eq(clients.id, clientId));
    }
  }
});
