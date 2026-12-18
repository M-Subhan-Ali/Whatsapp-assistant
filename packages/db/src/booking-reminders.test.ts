import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import {
  bookingReminders,
  bookings,
  clients,
  conversations,
  customers,
  knowledgeItems,
  phoneNumbers,
} from "./schema.ts";
import { withTenant } from "./tenant.ts";
import {
  listDueBookingReminders,
  loadReminderFacts,
  lockBookingReminder,
  markReminderFailed,
  markReminderSent,
  queueDueBookingReminders,
} from "./booking-reminders.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const NOW = new Date("2026-12-14T06:00:00Z");
const at = (hhmm: string, day = "2026-12-14") => new Date(`${day}T${hhmm}:00Z`);
/** Reminder rows are stamped with the real clock when queued, so sending is judged by it too. */
const REAL = () => new Date();
const RULES = { leadMinutes: 180, minBookedAheadMinutes: 240 };

let a: string;
let b: string;
let customerA: string;
let convA: string;
let customerB: string;
let phoneAWa: string;
let serviceA: string;
let n = 0;
const ids: Record<string, string> = {};

async function seedClient(name: string) {
  const [c] = await db
    .insert(clients)
    .values({
      name,
      slug: `${name.toLowerCase()}-${run}`,
      businessType: "test",
      timezone: "Asia/Karachi",
    })
    .returning({ id: clients.id });
  n += 1;
  const waPhoneNumberId = `wa-rem-${run}-${n}`;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId: c!.id, waPhoneNumberId, displayNumber: `+9200000040${n}` })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId: c!.id, waId: `92306${run.slice(0, 5)}${n}`.slice(0, 15), name: "Ali" })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({
      clientId: c!.id,
      customerId: cu!.id,
      phoneNumberId: p!.id,
      lastInboundAt: new Date("2026-12-13T10:00:00Z"),
    })
    .returning({ id: conversations.id });
  return { clientId: c!.id, customerId: cu!.id, conversationId: cv!.id, waPhoneNumberId };
}

async function book(
  key: string,
  clientId: string,
  customerId: string,
  start: string,
  end: string,
  over: {
    status?: "pending" | "confirmed" | "cancelled" | "done";
    createdAt?: Date;
    conversationId?: string;
  } = {},
) {
  const [row] = await db
    .insert(bookings)
    .values({
      clientId,
      customerId,
      conversationId: over.conversationId ?? null,
      serviceId: clientId === a ? serviceA : null,
      startsAt: at(start),
      endsAt: at(end),
      blockedUntil: at(end),
      status: over.status ?? "confirmed",
      createdAt: over.createdAt ?? new Date("2026-12-13T09:00:00Z"),
    })
    .returning({ id: bookings.id });
  ids[key] = row!.id;
}

before(async () => {
  const one = await seedClient("RemA");
  const two = await seedClient("RemB");
  a = one.clientId;
  b = two.clientId;
  customerA = one.customerId;
  customerB = two.customerId;
  convA = one.conversationId;
  phoneAWa = one.waPhoneNumberId;
  const [svc] = await db
    .insert(knowledgeItems)
    .values({ clientId: a, kind: "service", name: "Haircut", durationMinutes: 60 })
    .returning({ id: knowledgeItems.id });
  serviceA = svc!.id;

  await book("due", a, customerA, "07:00", "08:00", { conversationId: convA });
  await book("recent", a, customerA, "08:00", "09:00", {
    createdAt: new Date("2026-12-14T05:00:00Z"),
  }); // made an hour ago
  await book("pending", a, customerA, "06:10", "06:40", { status: "pending" });
  await book("cancelled", a, customerA, "06:45", "07:00", { status: "cancelled" });
  await book("past", a, customerA, "05:00", "05:30");
  await book("far", a, customerA, "10:00", "11:00");
  await book("otherBusiness", b, customerB, "07:00", "08:00");
});

after(async () => {
  for (const id of [a, b]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

const remindersFor = async (clientId: string) =>
  db.select().from(bookingReminders).where(eq(bookingReminders.clientId, clientId));

test("only confirmed bookings that are close enough, and were not just made, get a reminder", async () => {
  const queued = await queueDueBookingReminders(db, { now: NOW, ...RULES });
  assert.ok(queued >= 2); // this business's, and the other business's
  const mine = await remindersFor(a);
  assert.deepEqual(
    mine.map((r) => r.bookingId),
    [ids.due],
  );
  assert.equal(mine[0]!.status, "pending");
  assert.deepEqual(
    (await remindersFor(b)).map((r) => r.bookingId),
    [ids.otherBusiness],
  );
});

test("running it again, or later the same day, never queues the same booking twice", async () => {
  await queueDueBookingReminders(db, { now: NOW, ...RULES });
  await queueDueBookingReminders(db, { now: new Date("2026-12-14T06:30:00Z"), ...RULES });
  assert.equal((await remindersFor(a)).length, 1);
});

test("a booking becomes due once it is within the lead time, not before", async () => {
  // At 06:59 the 10:00 booking is 3 h 1 min away; at 07:00 it is exactly 3 h away.
  await queueDueBookingReminders(db, { now: new Date("2026-12-14T06:59:00Z"), ...RULES });
  assert.ok(!(await remindersFor(a)).some((r) => r.bookingId === ids.far));
  await queueDueBookingReminders(db, { now: new Date("2026-12-14T07:00:00Z"), ...RULES });
  assert.ok((await remindersFor(a)).some((r) => r.bookingId === ids.far));
});

test("a reminder is picked up once, sent, and then never again", async () => {
  const due = await listDueBookingReminders(db, { now: REAL() });
  const mine = due.filter((d) => d.clientId === a);
  assert.ok(mine.length >= 1);
  const first = mine[0]!;

  await withTenant(db, a, async (tx) => {
    const locked = await lockBookingReminder(tx, first.id);
    assert.ok(locked);
    await markReminderSent(tx, first.id, "template", REAL());
  });
  const again = await withTenant(db, a, (tx) => lockBookingReminder(tx, first.id));
  assert.equal(again, null);
  assert.ok(!(await listDueBookingReminders(db, { now: REAL() })).some((d) => d.id === first.id));
  const [row] = await db.select().from(bookingReminders).where(eq(bookingReminders.id, first.id));
  assert.equal(row!.status, "sent");
  assert.equal(row!.detail, "template");
});

test("a failed reminder waits for its retry time, and gives up when told to", async () => {
  const [row] = await remindersFor(b);
  const retryAt = new Date(REAL().getTime() + 60_000);
  await withTenant(db, b, (tx) => markReminderFailed(tx, row!.id, { error: "503", retryAt }));
  assert.ok(!(await listDueBookingReminders(db, { now: REAL() })).some((d) => d.id === row!.id));
  assert.ok(
    (await listDueBookingReminders(db, { now: new Date(retryAt.getTime() + 1) })).some(
      (d) => d.id === row!.id,
    ),
  );
  await withTenant(db, b, (tx) =>
    markReminderFailed(tx, row!.id, { error: "gone", retryAt: null }),
  );
  const [after_] = await remindersFor(b);
  assert.equal(after_!.status, "failed");
  assert.equal(after_!.attempts, 2);
});

test("the facts for a reminder: what to say, who to, and from which number", async () => {
  const facts = (await withTenant(db, a, (tx) => loadReminderFacts(tx, ids.due!)))!;
  assert.equal(facts.status, "confirmed");
  assert.equal(facts.serviceName, "Haircut");
  assert.equal(facts.businessName, "RemA");
  assert.equal(facts.timeZone, "Asia/Karachi");
  assert.equal(facts.startsAt.toISOString(), at("07:00").toISOString());
  assert.equal(facts.connection.waPhoneNumberId, phoneAWa);
  assert.equal(facts.lastInboundAt?.toISOString(), "2026-12-13T10:00:00.000Z");
  assert.match(facts.customerWaId, /^92306/);
});

test("a booking made with no chat still has a number to send from", async () => {
  const facts = (await withTenant(db, a, (tx) => loadReminderFacts(tx, ids.far!)))!;
  assert.equal(facts.connection.waPhoneNumberId, phoneAWa);
});

test("a cancelled booking says so, and another business cannot read it", async () => {
  const cancelled = (await withTenant(db, a, (tx) => loadReminderFacts(tx, ids.cancelled!)))!;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(await withTenant(db, b, (tx) => loadReminderFacts(tx, ids.due!)), null);
  assert.equal(
    await withTenant(db, a, (tx) => loadReminderFacts(tx, "00000000-0000-4000-8000-000000000000")),
    null,
  );
});

test("deleting a booking removes its reminder", async () => {
  await db.delete(bookings).where(eq(bookings.id, ids.far!));
  assert.ok(!(await remindersFor(a)).some((r) => r.bookingId === ids.far));
});
