import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { FakeWhatsAppClient, WhatsAppSendError, createLogger, reminderWhen } from "@app/core";
import type { SendResult, WhatsAppClient } from "@app/core";
import {
  MAX_REMINDER_ATTEMPTS,
  bookingReminders,
  bookings,
  clients,
  conversations,
  customers,
  knowledgeItems,
} from "@app/db";
import {
  queueBookingReminders,
  sendBookingReminder,
  sendDueBookingReminders,
} from "./booking-reminders.ts";
import { setupTestDb } from "./test-helpers.ts";

const t = setupTestDb("brem");
const log = createLogger({ service: "test", level: "silent" });
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KHI = "Asia/Karachi";

// Everything is judged on the real clock: reminder rows are stamped with it when queued.
const NOW = new Date();
const deps = (whatsapp: WhatsAppClient, now = NOW) => ({ db: t.db, whatsapp, log, now: () => now });

let clientId: string;
let customerId: string;
let conversationId: string;
let serviceId: string;
let customerWaId: string;
let n = 0;

before(async () => {
  await t.create();
  clientId = t.tenant.clientId;
  await t.db
    .update(clients)
    .set({ name: "Glow Salon", timezone: KHI })
    .where(eq(clients.id, clientId));
  const [cust] = await t.db
    .insert(customers)
    .values({ clientId, waId: `92307${t.run.slice(0, 5)}`.slice(0, 15), name: "Ali" })
    .returning({ id: customers.id, waId: customers.waId });
  customerId = cust!.id;
  customerWaId = cust!.waId;
  const [conv] = await t.db
    .insert(conversations)
    .values({ clientId, customerId, phoneNumberId: t.tenant.phoneNumberId })
    .returning({ id: conversations.id });
  conversationId = conv!.id;
  const [svc] = await t.db
    .insert(knowledgeItems)
    .values({ clientId, kind: "service", name: "Haircut", durationMinutes: 60 })
    .returning({ id: knowledgeItems.id });
  serviceId = svc!.id;
});
after(() => t.destroy());

/** A confirmed booking `inHours` from now, each on its own day so they never overlap. */
async function booking(
  inHours: number,
  over: {
    status?: "pending" | "confirmed" | "cancelled" | "done";
    madeAgoHours?: number;
    /** Start at exactly this many hours from now, instead of being moved days away. */
    exact?: boolean;
  } = {},
) {
  n += 1;
  const startsAt = new Date(NOW.getTime() + inHours * HOUR + (over.exact ? 0 : n * DAY * 10));
  const [row] = await t.db
    .insert(bookings)
    .values({
      clientId,
      customerId,
      conversationId,
      serviceId,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR),
      blockedUntil: new Date(startsAt.getTime() + HOUR),
      status: over.status ?? "confirmed",
      createdAt: new Date(NOW.getTime() - (over.madeAgoHours ?? 48) * HOUR),
    })
    .returning({ id: bookings.id, startsAt: bookings.startsAt });
  return row!;
}

/** A reminder waiting to be sent for this booking. */
async function waiting(bookingId: string) {
  const [row] = await t.db
    .insert(bookingReminders)
    .values({ clientId, bookingId })
    .returning({ id: bookingReminders.id });
  return { id: row!.id, clientId };
}
const row = async (id: string) =>
  (await t.db.select().from(bookingReminders).where(eq(bookingReminders.id, id)))[0]!;
const customerLastWrote = (when: Date | null) =>
  t.db
    .update(conversations)
    .set({ lastInboundAt: when })
    .where(eq(conversations.id, conversationId));
const language = (code: string) =>
  t.db.update(clients).set({ defaultLanguage: code }).where(eq(clients.id, clientId));

test("a customer who has not written for days gets the approved template", async () => {
  await customerLastWrote(new Date(NOW.getTime() - 3 * DAY));
  await language("en");
  const b = await booking(2);
  const item = await waiting(b.id);
  const whatsapp = new FakeWhatsAppClient();

  assert.equal(await sendBookingReminder(deps(whatsapp), item), "sent");
  assert.equal(whatsapp.sent.length, 0);
  assert.equal(whatsapp.sentTemplates.length, 1);
  const sent = whatsapp.sentTemplates[0]!;
  assert.equal(sent.name, "booking_reminder");
  assert.equal(sent.language, "en");
  assert.equal(sent.to, customerWaId);
  assert.equal(sent.waPhoneNumberId, t.waPhoneNumberId);
  assert.deepEqual(sent.params, ["Glow Salon", "Haircut", reminderWhen(b.startsAt, KHI)]);
  const done = await row(item.id);
  assert.equal(done.status, "sent");
  assert.equal(done.detail, "template");
  assert.ok(done.sentAt);
});

test("a customer who wrote in the last 24 hours gets a plain message with the same words", async () => {
  await customerLastWrote(new Date(NOW.getTime() - HOUR));
  const b = await booking(2);
  const item = await waiting(b.id);
  const whatsapp = new FakeWhatsAppClient();

  assert.equal(await sendBookingReminder(deps(whatsapp), item), "sent");
  assert.equal(whatsapp.sentTemplates.length, 0);
  assert.equal(
    whatsapp.sent[0]!.text,
    `Reminder from Glow Salon: your Haircut is booked for ${reminderWhen(b.startsAt, KHI)}. Reply here if you need to change or cancel.`,
  );
  assert.equal((await row(item.id)).detail, "text");
});

test("an Urdu business sends the Urdu template", async () => {
  await customerLastWrote(null);
  await language("ur");
  const item = await waiting((await booking(2)).id);
  const whatsapp = new FakeWhatsAppClient();
  await sendBookingReminder(deps(whatsapp), item);
  assert.equal(whatsapp.sentTemplates[0]!.language, "ur");
  await language("en");
});

test("a booking that was cancelled, or has already started, is not reminded", async () => {
  const whatsapp = new FakeWhatsAppClient();

  const cancelled = await waiting((await booking(2, { status: "cancelled" })).id);
  assert.equal(await sendBookingReminder(deps(whatsapp), cancelled), "skipped");
  assert.equal((await row(cancelled.id)).detail, "booking_cancelled");

  const pending = await waiting((await booking(2, { status: "pending" })).id);
  assert.equal(await sendBookingReminder(deps(whatsapp), pending), "skipped");

  const started = await waiting((await booking(2)).id);
  const later = new Date(NOW.getTime() + 3 * HOUR + 10 * DAY * n); // after the booking began
  assert.equal(await sendBookingReminder(deps(whatsapp, later), started), "skipped");
  assert.equal((await row(started.id)).detail, "already_started");

  assert.equal(whatsapp.sentTemplates.length + whatsapp.sent.length, 0);
});

test("a reminder is never sent twice", async () => {
  await customerLastWrote(null);
  const item = await waiting((await booking(2)).id);
  const whatsapp = new FakeWhatsAppClient();
  assert.equal(await sendBookingReminder(deps(whatsapp), item), "sent");
  assert.equal(await sendBookingReminder(deps(whatsapp), item), "busy");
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

test("a temporary failure is retried with a growing wait, then given up on", async () => {
  await customerLastWrote(null);
  const item = await waiting((await booking(2)).id);
  const whatsapp = failingWith(503);

  assert.equal(await sendBookingReminder(deps(whatsapp), item), "retry");
  let r = await row(item.id);
  assert.equal(r.status, "pending");
  assert.equal(r.attempts, 1);
  assert.equal(r.nextAttemptAt.getTime(), NOW.getTime() + 30_000);

  assert.equal(await sendBookingReminder(deps(whatsapp), item), "retry");
  r = await row(item.id);
  assert.equal(r.nextAttemptAt.getTime(), NOW.getTime() + 60_000);

  for (let i = r.attempts; i < MAX_REMINDER_ATTEMPTS - 1; i++) {
    await sendBookingReminder(deps(whatsapp), item);
  }
  assert.equal(await sendBookingReminder(deps(whatsapp), item), "failed");
  assert.equal((await row(item.id)).status, "failed");
});

test("WhatsApp refusing for good is final straight away", async () => {
  const item = await waiting((await booking(2)).id);
  assert.equal(await sendBookingReminder(deps(failingWith(400)), item), "failed");
  const r = await row(item.id);
  assert.equal(r.attempts, 1);
  assert.match(r.detail ?? "", /400/);
});

test("from a confirmed booking to a sent reminder: queued once it is close, sent by the timer's pass", async () => {
  await customerLastWrote(null);
  const soon = await booking(1, { exact: true }); // 1 hour away, made 2 days ago
  const justMade = await booking(2, { exact: true, madeAgoHours: 1 }); // close, but made an hour ago
  const farOff = await booking(10, { exact: true }); // too far away yet

  const queued = await queueBookingReminders(deps(new FakeWhatsAppClient()));
  assert.ok(queued >= 1);
  const rows = await t.db
    .select()
    .from(bookingReminders)
    .where(eq(bookingReminders.clientId, clientId));
  const has = (id: string) => rows.some((r) => r.bookingId === id);
  assert.equal(has(soon.id), true);
  assert.equal(has(justMade.id), false, "a booking made an hour ago is not reminded");
  assert.equal(has(farOff.id), false);

  const whatsapp = new FakeWhatsAppClient();
  const totals = await sendDueBookingReminders(deps(whatsapp, new Date(Date.now() + 1000)));
  assert.ok(totals.sent >= 1);
  assert.ok(whatsapp.sentTemplates.some((s) => s.params[2] === reminderWhen(soon.startsAt, KHI)));
  const [mine] = rows.filter((r) => r.bookingId === soon.id);
  assert.equal((await row(mine!.id)).status, "sent");

  // Running the whole pass again sends nothing more for it.
  const again = new FakeWhatsAppClient();
  await sendDueBookingReminders(deps(again, new Date(Date.now() + 2000)));
  assert.ok(!again.sentTemplates.some((s) => s.params[2] === reminderWhen(soon.startsAt, KHI)));
});
