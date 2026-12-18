import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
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
import {
  NO_OVERLAP_CONSTRAINT,
  createBooking,
  isOverlapViolation,
  listBusyRanges,
  type NewBooking,
} from "./bookings.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let a: string;
let b: string;
let chatA: string;
let chatA2: string;
let chatB: string;
let serviceA: string;
let n = 0;

// Times on one fixed day, in UTC for simplicity.
const t = (hhmm: string) => new Date(`2026-12-14T${hhmm}:00Z`);

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "BookA", slug: `book-a-${run}`, businessType: "test" },
      { name: "BookB", slug: `book-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  const chat = async (clientId: string) => {
    n += 1;
    const [phone] = await db
      .insert(phoneNumbers)
      .values({
        clientId,
        waPhoneNumberId: `wa-book-${run}-${n}`,
        displayNumber: `+9200000010${n}`,
      })
      .returning({ id: phoneNumbers.id });
    const [cust] = await db
      .insert(customers)
      .values({ clientId, waId: `92303${run.slice(0, 5)}${n}`.slice(0, 15) })
      .returning({ id: customers.id });
    const [conv] = await db
      .insert(conversations)
      .values({ clientId, customerId: cust!.id, phoneNumberId: phone!.id })
      .returning({ id: conversations.id });
    return conv!.id;
  };
  chatA = await chat(a);
  chatA2 = await chat(a);
  chatB = await chat(b);
  const [svc] = await db
    .insert(knowledgeItems)
    .values({
      clientId: a,
      kind: "service",
      name: "Haircut",
      durationMinutes: 60,
      bufferMinutes: 15,
    })
    .returning({ id: knowledgeItems.id });
  serviceA = svc!.id;
});

after(async () => {
  for (const id of [a, b]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

const request = (
  over: Partial<NewBooking> & Pick<NewBooking, "startsAt" | "endsAt">,
): NewBooking => ({
  clientId: a,
  conversationId: chatA,
  serviceId: serviceA,
  blockedUntil: over.endsAt,
  ...over,
});
const book = (input: NewBooking) =>
  withTenant(db, input.clientId, (tx) => createBooking(tx, input));

test("a free time is booked as pending, with the customer taken from the chat", async () => {
  const res = await book(
    request({ startsAt: t("09:00"), endsAt: t("10:00"), blockedUntil: t("10:15") }),
  );
  assert.ok(res.ok && !res.alreadyBooked);
  if (!res.ok) return;
  const [row] = await db.select().from(bookings).where(eq(bookings.id, res.bookingId));
  assert.equal(row!.status, "pending");
  assert.equal(row!.serviceId, serviceA);
  assert.equal(row!.blockedUntil.toISOString(), t("10:15").toISOString());
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, chatA));
  assert.equal(row!.customerId, conv!.customerId);
});

test("asking again for the same chat, service and time returns the booking already made", async () => {
  const input = request({ startsAt: t("09:00"), endsAt: t("10:00"), blockedUntil: t("10:15") });
  const again = await book(input);
  assert.ok(again.ok && again.alreadyBooked);
  const all = await db.select().from(bookings).where(eq(bookings.clientId, a));
  assert.equal(all.length, 1);
});

test("overlapping the booking, or its gap, is refused; touching it is fine", async () => {
  const other = (startsAt: Date, endsAt: Date, blockedUntil = endsAt) =>
    book(request({ conversationId: chatA2, startsAt, endsAt, blockedUntil }));
  assert.deepEqual(await other(t("09:30"), t("10:30")), { ok: false, error: "slot_taken" }); // inside
  assert.deepEqual(await other(t("08:30"), t("09:30")), { ok: false, error: "slot_taken" }); // runs into it
  assert.deepEqual(await other(t("10:05"), t("10:10")), { ok: false, error: "slot_taken" }); // inside its gap
});

test("a booking can start the moment the earlier one's gap ends, or end as the next begins", async () => {
  const early = await book(
    request({ conversationId: chatA2, startsAt: t("08:00"), endsAt: t("09:00") }),
  );
  assert.ok(early.ok, "ends exactly when the first starts");
  const late = await book(
    request({ conversationId: chatA2, startsAt: t("10:15"), endsAt: t("11:15") }),
  );
  assert.ok(late.ok, "starts exactly when the first one's gap ends");
});

test("a cancelled booking frees its time", async () => {
  const [row] = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.clientId, a), eq(bookings.startsAt, t("09:00"))));
  await db.update(bookings).set({ status: "cancelled" }).where(eq(bookings.id, row!.id));
  const res = await book(
    request({ conversationId: chatA2, startsAt: t("09:15"), endsAt: t("09:45") }),
  );
  assert.ok(res.ok);
});

test("busy ranges list only live bookings that touch the window", async () => {
  const inWindow = await withTenant(db, a, (tx) =>
    listBusyRanges(tx, { from: t("00:00"), to: t("23:59") }),
  );
  assert.ok(inWindow.length >= 3);
  const none = await withTenant(db, a, (tx) =>
    listBusyRanges(tx, {
      from: new Date("2026-12-20T00:00:00Z"),
      to: new Date("2026-12-21T00:00:00Z"),
    }),
  );
  assert.deepEqual(none, []);
  // A window starting exactly when the last booking's gap ends does not include it.
  const edge = await withTenant(db, a, (tx) =>
    listBusyRanges(tx, { from: t("11:15"), to: t("12:00") }),
  );
  assert.deepEqual(edge, []);
});

test("two customers asking for the same time at once: exactly one gets it", async () => {
  const start = t("14:00");
  const end = t("15:00");
  const results = await Promise.all(
    [chatA, chatA2, chatA, chatA2, chatA, chatA2].map((conversationId) =>
      book(request({ conversationId, startsAt: start, endsAt: end, blockedUntil: t("15:15") })),
    ),
  );
  // Same chat asking twice is the same booking; different chats cannot both have it.
  const created = new Set(results.filter((r) => r.ok).map((r) => (r.ok ? r.bookingId : "")));
  assert.equal(created.size, 1, JSON.stringify(results));
  const live = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.clientId, a), eq(bookings.startsAt, start)));
  assert.equal(live.length, 1);
});

test("the database refuses a booking that ends before it starts or blocks less than it lasts", async () => {
  for (const bad of [
    { startsAt: t("16:00"), endsAt: t("15:00"), blockedUntil: t("17:00") },
    { startsAt: t("16:00"), endsAt: t("17:00"), blockedUntil: t("16:30") },
  ]) {
    await assert.rejects(
      db.insert(bookings).values({
        clientId: a,
        customerId: (await db.select().from(customers).where(eq(customers.clientId, a)))[0]!.id,
        ...bad,
      }),
      (err: unknown) => {
        const cause = (err as { cause?: { code?: string; constraint_name?: string } }).cause;
        assert.equal(cause?.code, "23514");
        assert.equal(cause?.constraint_name, "bookings_span_chk");
        return true;
      },
    );
  }
});

test("another business's calendar is separate: the same time is free there", async () => {
  const res = await book(
    request({ clientId: b, conversationId: chatB, startsAt: t("09:00"), endsAt: t("10:00") }),
  );
  assert.ok(res.ok);
  const busyA = await withTenant(db, a, (tx) =>
    listBusyRanges(tx, { from: t("00:00"), to: t("23:59") }),
  );
  const busyB = await withTenant(db, b, (tx) =>
    listBusyRanges(tx, { from: t("00:00"), to: t("23:59") }),
  );
  assert.equal(busyB.length, 1);
  assert.ok(busyA.length > busyB.length);
});

test("an unknown chat cannot make a booking", async () => {
  const res = await book(
    request({
      conversationId: "00000000-0000-4000-8000-000000000000",
      startsAt: t("18:00"),
      endsAt: t("19:00"),
    }),
  );
  assert.deepEqual(res, { ok: false, error: "conversation_not_found" });
});

// ---------------------------------------------------------------- the database rule itself
// These write straight to the table, skipping createBooking's own checks and lock, to show the
// database refuses a double booking even if the code were wrong or bypassed.

const DAY2 = (hhmm: string) => new Date(`2026-12-15T${hhmm}:00Z`);
let rawCustomer: string;

async function rawInsert(
  clientId: string,
  startsAt: Date,
  endsAt: Date,
  blockedUntil = endsAt,
  status: "pending" | "confirmed" | "cancelled" | "done" = "pending",
) {
  return db
    .insert(bookings)
    .values({ clientId, customerId: rawCustomer, startsAt, endsAt, blockedUntil, status })
    .returning({ id: bookings.id });
}

test("the database itself refuses two live bookings that overlap", async () => {
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, chatA));
  rawCustomer = conv!.customerId;
  await rawInsert(a, DAY2("09:00"), DAY2("10:00"), DAY2("10:15"));

  for (const [from, to] of [
    ["09:00", "10:00"], // identical
    ["09:30", "10:30"], // overlaps the end
    ["08:30", "09:30"], // overlaps the start
    ["09:15", "09:45"], // inside
    ["10:05", "10:10"], // inside the gap after it
  ] as const) {
    await assert.rejects(rawInsert(a, DAY2(from), DAY2(to)), (err: unknown) => {
      assert.equal(isOverlapViolation(err), true, `${from}-${to}`);
      const cause = (err as { cause?: { code?: string; constraint_name?: string } }).cause;
      assert.equal(cause?.code, "23P01");
      assert.equal(cause?.constraint_name, NO_OVERLAP_CONSTRAINT);
      return true;
    });
  }
});

test("touching is allowed: a booking may end as another starts, or start as a gap ends", async () => {
  await rawInsert(a, DAY2("08:00"), DAY2("09:00")); // ends exactly when the 09:00 one starts
  await rawInsert(a, DAY2("10:15"), DAY2("11:00")); // starts exactly when its gap ends
  const live = await db.select().from(bookings).where(eq(bookings.clientId, a));
  assert.ok(live.length >= 3);
});

test("cancelled and done bookings hold no time, but pending and confirmed ones do", async () => {
  await rawInsert(a, DAY2("14:00"), DAY2("15:00"), DAY2("15:00"), "cancelled");
  await rawInsert(a, DAY2("14:00"), DAY2("15:00"), DAY2("15:00"), "done");
  await rawInsert(a, DAY2("14:00"), DAY2("15:00"), DAY2("15:00"), "confirmed");
  await assert.rejects(rawInsert(a, DAY2("14:30"), DAY2("15:30")), isOverlapViolation);
  await assert.rejects(
    rawInsert(a, DAY2("14:30"), DAY2("15:30"), DAY2("15:30"), "confirmed"),
    isOverlapViolation,
  );
});

test("a cancelled booking cannot be brought back if its time has since been taken", async () => {
  const [gone] = await rawInsert(a, DAY2("16:00"), DAY2("17:00"), DAY2("17:00"), "cancelled");
  await rawInsert(a, DAY2("16:00"), DAY2("17:00")); // someone else now has that time
  await assert.rejects(
    db.update(bookings).set({ status: "pending" }).where(eq(bookings.id, gone!.id)),
    isOverlapViolation,
  );
});

test("another business may hold the very same time", async () => {
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, chatB));
  const before = rawCustomer;
  rawCustomer = conv!.customerId;
  try {
    await rawInsert(b, DAY2("09:00"), DAY2("10:00"), DAY2("10:15"));
  } finally {
    rawCustomer = before;
  }
});

test("with no lock and no check at all, six simultaneous inserts of one time leave exactly one", async () => {
  const attempts = await Promise.allSettled(
    Array.from({ length: 6 }, () => rawInsert(a, DAY2("19:00"), DAY2("20:00"), DAY2("20:15"))),
  );
  assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of attempts) {
    if (r.status === "rejected") assert.equal(isOverlapViolation(r.reason), true);
  }
});

test("if the database refuses at the last moment, createBooking answers slot_taken and stays usable", async () => {
  // Another transaction has inserted the same time but not yet committed, so createBooking's own
  // check cannot see it. Its insert waits, then the database refuses it once the other commits.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const holder = db.transaction(async (tx) => {
    await tx.insert(bookings).values({
      clientId: a,
      customerId: rawCustomer,
      startsAt: DAY2("21:00"),
      endsAt: DAY2("22:00"),
      blockedUntil: DAY2("22:00"),
    });
    await gate;
  });
  await new Promise((resolve) => setTimeout(resolve, 150));

  const attempt = withTenant(db, a, async (tx) => {
    const result = await createBooking(
      tx,
      request({ conversationId: chatA2, startsAt: DAY2("21:00"), endsAt: DAY2("22:00") }),
    );
    // The transaction is still fine after the refusal: it can run another query.
    const stillWorks = await listBusyRanges(tx, { from: DAY2("00:00"), to: DAY2("23:59") });
    return { result, stillWorks: Array.isArray(stillWorks) };
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  await holder;

  const { result, stillWorks } = await attempt;
  assert.deepEqual(result, { ok: false, error: "slot_taken" });
  assert.equal(stillWorks, true);
});

test("ordinary errors are not mistaken for a double booking", () => {
  assert.equal(isOverlapViolation(new Error("boom")), false);
  assert.equal(isOverlapViolation(null), false);
  assert.equal(
    isOverlapViolation({ cause: { code: "23514", constraint_name: "bookings_span_chk" } }),
    false,
  );
  assert.equal(
    isOverlapViolation({ cause: { code: "23P01", constraint_name: "other_rule" } }),
    false,
  );
});
