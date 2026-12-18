import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, sql as dsql } from "drizzle-orm";
import { createDb } from "./client.ts";
import {
  bookings,
  clients,
  conversations,
  customers,
  knowledgeItems,
  phoneNumbers,
} from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { getChangeMarker } from "./change-marker.ts";
import { listBookingsInRange, markBookingDone, ownerCancelBooking } from "./bookings-admin.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00Z`);
const MON = "2026-12-14";
const TUE = "2026-12-15";

let a: string;
let b: string;
let aliId: string;
let saraId: string;
let theirsId: string;
let convId: string;
let serviceId: string;
const ids: Record<string, string> = {};

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "CalA", slug: `cal-a-${run}`, businessType: "test" },
      { name: "CalB", slug: `cal-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  const [phone] = await db
    .insert(phoneNumbers)
    .values({ clientId: a, waPhoneNumberId: `wa-cal-${run}`, displayNumber: "+920000000501" })
    .returning({ id: phoneNumbers.id });
  const person = async (clientId: string, waId: string, name: string | null) =>
    (
      await db.insert(customers).values({ clientId, waId, name }).returning({ id: customers.id })
    )[0]!.id;
  aliId = await person(a, `92308${run.slice(0, 5)}1`, "Ali");
  saraId = await person(a, `92308${run.slice(0, 5)}2`, null);
  theirsId = await person(b, `92308${run.slice(0, 5)}3`, "Theirs");
  const [conv] = await db
    .insert(conversations)
    .values({ clientId: a, customerId: aliId, phoneNumberId: phone!.id })
    .returning({ id: conversations.id });
  convId = conv!.id;
  const [svc] = await db
    .insert(knowledgeItems)
    .values({ clientId: a, kind: "service", name: "Haircut", durationMinutes: 60 })
    .returning({ id: knowledgeItems.id });
  serviceId = svc!.id;

  const book = async (
    key: string,
    clientId: string,
    customerId: string,
    day: string,
    from: string,
    to: string,
    over: {
      status?: "pending" | "confirmed" | "cancelled" | "done";
      conversationId?: string;
      serviceId?: string;
      notes?: string;
    } = {},
  ) => {
    const [row] = await db
      .insert(bookings)
      .values({
        clientId,
        customerId,
        conversationId: over.conversationId ?? null,
        serviceId: over.serviceId ?? null,
        startsAt: at(day, from),
        endsAt: at(day, to),
        blockedUntil: at(day, to),
        status: over.status ?? "confirmed",
        notes: over.notes ?? null,
      })
      .returning({ id: bookings.id });
    ids[key] = row!.id;
  };
  await book("mon9", a, aliId, MON, "09:00", "10:00", {
    conversationId: convId,
    serviceId,
    notes: "Short on the sides",
  });
  await book("mon11", a, saraId, MON, "11:00", "12:00", { status: "pending" });
  await book("mon14", a, saraId, MON, "14:00", "15:00", { status: "cancelled" });
  await book("tue9", a, aliId, TUE, "09:00", "10:00");
  await book("theirs", b, theirsId, MON, "09:00", "10:00");
});

after(async () => {
  for (const id of [a, b]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

const inA = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, a, fn);
const statusOf = async (id: string) =>
  (await db.select().from(bookings).where(eq(bookings.id, id)))[0]!.status;

test("a range lists the bookings that start in it, soonest first, with every status", async () => {
  const day = await inA((tx) =>
    listBookingsInRange(tx, { from: at(MON, "00:00"), to: at(TUE, "00:00") }),
  );
  assert.deepEqual(
    day.map((x) => [x.id, x.status]),
    [
      [ids.mon9, "confirmed"],
      [ids.mon11, "pending"],
      [ids.mon14, "cancelled"],
    ],
  );
  const first = day[0]!;
  assert.equal(first.serviceName, "Haircut");
  assert.equal(first.customerName, "Ali");
  assert.equal(first.notes, "Short on the sides");
  assert.equal(first.conversationId, convId);
  assert.equal(day[1]!.customerName, null);
  assert.equal(day[1]!.conversationId, null);
});

test("the range includes its start and excludes its end", async () => {
  const exact = await inA((tx) =>
    listBookingsInRange(tx, { from: at(MON, "09:00"), to: at(MON, "11:00") }),
  );
  assert.deepEqual(
    exact.map((x) => x.id),
    [ids.mon9],
  ); // starts at 09:00 (in), 11:00 starts at the end (out)
  const week = await inA((tx) =>
    listBookingsInRange(tx, { from: at(MON, "00:00"), to: at("2026-12-21", "00:00") }),
  );
  assert.equal(week.length, 4);
});

test("a pending hold past its 30 minutes is flagged as expired, a fresh one is not", async () => {
  const before_ = await inA((tx) =>
    listBookingsInRange(tx, { from: at(MON, "00:00"), to: at(TUE, "00:00") }),
  );
  assert.equal(before_.find((x) => x.id === ids.mon11)!.holdExpired, false);
  await db
    .update(bookings)
    .set({ createdAt: dsql`now() - interval '31 minutes'` })
    .where(eq(bookings.id, ids.mon11!));
  const after_ = await inA((tx) =>
    listBookingsInRange(tx, { from: at(MON, "00:00"), to: at(TUE, "00:00") }),
  );
  assert.equal(after_.find((x) => x.id === ids.mon11)!.holdExpired, true);
  assert.equal(after_.find((x) => x.id === ids.mon9)!.holdExpired, false); // confirmed is never "expired"
});

test("another business's bookings never appear", async () => {
  const mine = await inA((tx) =>
    listBookingsInRange(tx, { from: at(MON, "00:00"), to: at(TUE, "00:00") }),
  );
  assert.ok(!mine.some((x) => x.id === ids.theirs));
  const theirs = await withTenant(db, b, (tx) =>
    listBookingsInRange(tx, { from: at(MON, "00:00"), to: at(TUE, "00:00") }),
  );
  assert.deepEqual(
    theirs.map((x) => x.id),
    [ids.theirs],
  );
});

test("the owner cancels a held or confirmed booking, and the time is free again at once", async () => {
  const marker = await inA((tx) => getChangeMarker(tx));
  const res = await inA((tx) => ownerCancelBooking(tx, ids.mon9!));
  assert.deepEqual(res, { ok: true, conversationId: convId });
  assert.equal(await statusOf(ids.mon9!), "cancelled");
  // The same time can now be booked again (the database rule would refuse it otherwise).
  await db.insert(bookings).values({
    clientId: a,
    customerId: saraId,
    startsAt: at(MON, "09:00"),
    endsAt: at(MON, "10:00"),
    blockedUntil: at(MON, "10:00"),
  });
  // The dashboard's live check notices the change.
  assert.notEqual(await inA((tx) => getChangeMarker(tx)), marker);

  const held = await inA((tx) => ownerCancelBooking(tx, ids.mon11!));
  assert.equal(held.ok, true);
  assert.equal(await statusOf(ids.mon11!), "cancelled");
});

test("cancelling twice, a finished booking, or someone else's booking is reported, not done", async () => {
  assert.deepEqual(await inA((tx) => ownerCancelBooking(tx, ids.mon9!)), {
    ok: false,
    reason: "already_cancelled",
  });
  await db.update(bookings).set({ status: "done" }).where(eq(bookings.id, ids.tue9!));
  assert.deepEqual(await inA((tx) => ownerCancelBooking(tx, ids.tue9!)), {
    ok: false,
    reason: "finished",
  });
  assert.deepEqual(await inA((tx) => ownerCancelBooking(tx, ids.theirs!)), {
    ok: false,
    reason: "not_found",
  });
  assert.deepEqual(
    await inA((tx) => ownerCancelBooking(tx, "00000000-0000-4000-8000-000000000000")),
    { ok: false, reason: "not_found" },
  );
  assert.equal(await statusOf(ids.theirs!), "confirmed");
});

test("a confirmed booking can be marked done once it has started, and not before", async () => {
  const [fresh] = await db
    .insert(bookings)
    .values({
      clientId: a,
      customerId: aliId,
      startsAt: at("2026-12-16", "09:00"),
      endsAt: at("2026-12-16", "10:00"),
      blockedUntil: at("2026-12-16", "10:00"),
      status: "confirmed",
    })
    .returning({ id: bookings.id });
  assert.deepEqual(await inA((tx) => markBookingDone(tx, fresh!.id, at("2026-12-16", "08:59"))), {
    ok: false,
    reason: "not_started",
  });
  assert.equal(await statusOf(fresh!.id), "confirmed");
  const done = await inA((tx) => markBookingDone(tx, fresh!.id, at("2026-12-16", "09:00")));
  assert.equal(done.ok, true);
  assert.equal(await statusOf(fresh!.id), "done");
  assert.deepEqual(await inA((tx) => markBookingDone(tx, fresh!.id, at("2026-12-17", "09:00"))), {
    ok: false,
    reason: "finished",
  });
});

test("a hold nobody confirmed, or a cancelled booking, cannot be marked done", async () => {
  const [hold] = await db
    .insert(bookings)
    .values({
      clientId: a,
      customerId: aliId,
      startsAt: at("2026-12-17", "09:00"),
      endsAt: at("2026-12-17", "10:00"),
      blockedUntil: at("2026-12-17", "10:00"),
      status: "pending",
    })
    .returning({ id: bookings.id });
  const later = at("2026-12-18", "00:00");
  assert.deepEqual(await inA((tx) => markBookingDone(tx, hold!.id, later)), {
    ok: false,
    reason: "not_confirmed",
  });
  assert.deepEqual(await inA((tx) => markBookingDone(tx, ids.mon14!, later)), {
    ok: false,
    reason: "not_confirmed",
  });
  assert.deepEqual(await inA((tx) => markBookingDone(tx, ids.theirs!, later)), {
    ok: false,
    reason: "not_found",
  });
});
