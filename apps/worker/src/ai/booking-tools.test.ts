import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq, sql as dsql } from "drizzle-orm";
import { zonedTime } from "@app/core";
import { createPresentation } from "./presentation.ts";
import {
  bookings,
  messages,
  clients,
  conversations,
  createDb,
  customers,
  importKnowledge,
  phoneNumbers,
  withTenant,
} from "@app/db";
import { createBookingTools } from "./booking-tools.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const KHI = "Asia/Karachi";
// Sunday 13 December 2026, 8 am in Karachi. The shop opens Monday and Tuesday, 09:00 to 12:00.
const NOW = zonedTime("2026-12-13", 8 * 60, KHI);
const MON = "2026-12-14";
const TUE = "2026-12-15";
const WED = "2026-12-16";

let shop: string;
let bare: string; // a business that never set opening hours
let rival: string;
let chat: string;
let chat2: string;
let bareChat: string;
let haircut: string;
let rivalService: string;
let n = 0;

const opts = { toolCallId: "t", messages: [] };
type Reply = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Execute = (input: object, options: object) => Promise<Reply>;

async function makeChat(clientId: string): Promise<string> {
  n += 1;
  const [phone] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-bt-${run}-${n}`, displayNumber: `+9200000020${n}` })
    .returning({ id: phoneNumbers.id });
  const [cust] = await db
    .insert(customers)
    .values({ clientId, waId: `92304${run.slice(0, 5)}${n}`.slice(0, 15) })
    .returning({ id: customers.id });
  const [conv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cust!.id, phoneNumberId: phone!.id })
    .returning({ id: conversations.id });
  return conv!.id;
}

const week = {
  mon: ["09:00", "12:00"],
  tue: ["09:00", "12:00"],
  wed: null,
  thu: null,
  fri: null,
  sat: null,
  sun: null,
};

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "BTShop", slug: `bt-shop-${run}`, businessType: "salon", timezone: KHI },
      { name: "BTBare", slug: `bt-bare-${run}`, businessType: "salon", timezone: KHI },
      { name: "BTRival", slug: `bt-rival-${run}`, businessType: "salon", timezone: KHI },
    ])
    .returning({ id: clients.id });
  shop = rows[0]!.id;
  bare = rows[1]!.id;
  rival = rows[2]!.id;
  chat = await makeChat(shop);
  chat2 = await makeChat(shop);
  bareChat = await makeChat(bare);

  await withTenant(db, shop, (tx) =>
    importKnowledge(tx, shop, [
      { kind: "hours", name: "Opening hours", description: "Mon and Tue 9 to 12", data: { week } },
      {
        kind: "service",
        name: "Haircut",
        priceMinor: 80000,
        durationMinutes: 60,
        bufferMinutes: 15,
        data: { aliases: ["trim"] },
      },
      { kind: "service", name: "Sold out service", durationMinutes: 30, available: false },
      { kind: "service", name: "Price on enquiry" },
    ]),
  );
  await withTenant(db, bare, (tx) =>
    importKnowledge(tx, bare, [{ kind: "service", name: "Haircut", durationMinutes: 30 }]),
  );
  await withTenant(db, rival, (tx) =>
    importKnowledge(tx, rival, [
      { kind: "hours", name: "Opening hours", data: { week } },
      { kind: "service", name: "Rival cut", durationMinutes: 30 },
    ]),
  );
  haircut = (await db.query.knowledgeItems.findFirst({
    where: (k, { and, eq }) => and(eq(k.clientId, shop), eq(k.name, "Haircut")),
  }))!.id;
  rivalService = (await db.query.knowledgeItems.findFirst({
    where: (k, { and, eq }) => and(eq(k.clientId, rival), eq(k.name, "Rival cut")),
  }))!.id;
});

after(async () => {
  for (const id of [shop, bare, rival]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

const tools = (clientId: string, conversationId: string, presentation = createPresentation()) => {
  const t = createBookingTools({
    db,
    clientId,
    conversationId,
    currency: "PKR",
    timeZone: KHI,
    now: () => NOW,
    presentation,
  });
  return {
    list: t.list_services.execute as unknown as Execute,
    check: t.check_slots.execute as unknown as Execute,
    book: t.create_booking.execute as unknown as Execute,
    confirm: t.confirm_booking.execute as unknown as Execute,
    mine: t.my_bookings.execute as unknown as Execute,
    cancel: t.cancel_booking.execute as unknown as Execute,
  };
};
const rowsFor = () => db.select().from(bookings).where(eq(bookings.clientId, shop));

test("list_services shows only services that can be booked, with length and price", async () => {
  const res = await tools(shop, chat).list({}, opts);
  assert.equal(res.ok, true);
  assert.deepEqual(
    res.services.map((s: Reply) => [s.name, s.lengthMinutes, s.price]),
    [["Haircut", 60, "Rs 800"]],
  );
  assert.deepEqual(res.services[0].alsoCalled, ["trim"]);
  assert.equal(res.services[0].serviceId, haircut);
});

test("check_slots offers the free half hours where a one-hour cut still fits", async () => {
  const res = await tools(shop, chat).check({ serviceId: haircut, date: MON }, opts);
  assert.equal(res.ok, true);
  assert.deepEqual(res.times, ["09:00", "09:30", "10:00", "10:30", "11:00"]);
  assert.equal(res.day, "Monday 14 December");
  assert.equal(res.nextDay, null);
  assert.equal(res.service, "Haircut");
});

test("a closed day has no times and points to the next day that has some", async () => {
  const res = await tools(shop, chat).check({ serviceId: haircut, date: WED }, opts);
  assert.equal(res.ok, true);
  assert.deepEqual(res.times, []);
  assert.equal(res.nextDay.date, "2026-12-21"); // the following Monday
  assert.equal(res.nextDay.times[0], "09:00");
});

test("booking a time holds it, with the gap after it kept free", async () => {
  const res = await tools(shop, chat).book({ serviceId: haircut, date: MON, time: "09:00" }, opts);
  assert.equal(res.ok, true);
  assert.equal(res.held, true);
  assert.deepEqual(
    [res.service, res.day, res.startsAt, res.endsAt, res.price],
    ["Haircut", "Monday 14 December", "09:00", "10:00", "Rs 800"],
  );
  const [row] = await rowsFor();
  assert.equal(row!.status, "pending");
  assert.equal(row!.startsAt.toISOString(), "2026-12-14T04:00:00.000Z");
  assert.equal(row!.endsAt.toISOString(), "2026-12-14T05:00:00.000Z");
  assert.equal(row!.blockedUntil.toISOString(), "2026-12-14T05:15:00.000Z"); // 15-minute gap
  assert.equal(row!.conversationId, chat);
});

test("the booked time and its gap vanish for the next customer", async () => {
  const res = await tools(shop, chat2).check({ serviceId: haircut, date: MON }, opts);
  // Blocked until 10:15, so the next start on the half-hour grid is 10:30 (and 11:00 still fits).
  assert.deepEqual(res.times, ["10:30", "11:00"]);
});

test("asking to book the same time again returns the same booking, not a second one", async () => {
  const again = await tools(shop, chat).book(
    { serviceId: haircut, date: MON, time: "09:00" },
    opts,
  );
  assert.equal(again.ok, true);
  assert.equal(again.held, true);
  assert.equal(again.alreadyBookedBefore, true);
  assert.deepEqual([again.startsAt, again.endsAt], ["09:00", "10:00"]);
  assert.equal((await rowsFor()).length, 1);
  assert.equal(again.bookingId, (await rowsFor())[0]!.id);
});

test("a time that is taken, off the grid, or outside opening hours cannot be booked", async () => {
  for (const [date, time] of [
    [MON, "09:30"], // inside the first booking
    [MON, "10:00"], // inside its gap
    [MON, "10:15"], // not on the half-hour grid
    [MON, "12:00"], // closing time
    [MON, "11:30"], // would run past closing
    [WED, "09:00"], // closed day
  ] as const) {
    const res = await tools(shop, chat2).book({ serviceId: haircut, date, time }, opts);
    assert.equal(res.ok, false, `${date} ${time}`);
    assert.match(res.error, /not available/);
  }
  assert.equal((await rowsFor()).length, 1);
});

test("the next customer can take the first time after the gap", async () => {
  const res = await tools(shop, chat2).book({ serviceId: haircut, date: MON, time: "10:30" }, opts);
  assert.equal(res.held, true);
  assert.equal((await rowsFor()).length, 2);
});

test("a date in the past, or one that is not a date, is refused clearly", async () => {
  for (const date of ["2026-12-12", "next monday", "2026-02-30"]) {
    const res = await tools(shop, chat).check({ serviceId: haircut, date }, opts);
    assert.equal(res.ok, false, date);
  }
  const past = await tools(shop, chat).check({ serviceId: haircut, date: "2026-12-12" }, opts);
  assert.match(past.error, /already passed/);
  const bad = await tools(shop, chat).book(
    { serviceId: haircut, date: "tomorrow", time: "09:00" },
    opts,
  );
  assert.match(bad.error, /YYYY-MM-DD/);
});

test("an unknown service, or another business's service, cannot be used", async () => {
  for (const serviceId of ["00000000-0000-4000-8000-000000000000", rivalService]) {
    const checked = await tools(shop, chat).check({ serviceId, date: TUE }, opts);
    assert.equal(checked.ok, false);
    assert.match(checked.error, /No such service/);
    const booked = await tools(shop, chat).book({ serviceId, date: TUE, time: "09:00" }, opts);
    assert.equal(booked.ok, false);
  }
  const rival_ = await db.select().from(bookings).where(eq(bookings.clientId, rival));
  assert.equal(rival_.length, 0);
});

test("a business that never set its opening hours cannot take bookings, and the model is told why", async () => {
  const t = tools(bare, bareChat);
  const listed = await t.list({}, opts);
  assert.equal(listed.ok, false);
  assert.match(listed.error, /opening hours/);
  const checked = await t.check({ serviceId: haircut, date: TUE }, opts);
  assert.equal(checked.ok, false);
  const none = await db.select().from(bookings).where(eq(bookings.clientId, bare));
  assert.equal(none.length, 0);
});

test("a cancelled booking gives its time back", async () => {
  const [first] = await db
    .select()
    .from(bookings)
    .where(
      and(eq(bookings.clientId, shop), eq(bookings.startsAt, new Date("2026-12-14T04:00:00Z"))),
    );
  await db.update(bookings).set({ status: "cancelled" }).where(eq(bookings.id, first!.id));
  const res = await tools(shop, chat).check({ serviceId: haircut, date: MON }, opts);
  assert.ok(res.times.includes("09:00"));
});

// ---------------------------------------------------------------- confirming and cancelling

let msgNo = 0;
/** What really happens in a chat after a hold: the summary is sent, then the customer answers. */
async function talkAfterHold(
  conversationId: string,
  bookingId: string,
  lines: { from: "assistant" | "customer"; body: string; type?: string; plusSeconds: number }[],
) {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId));
  for (const line of lines) {
    msgNo += 1;
    await db.insert(messages).values({
      clientId: shop,
      conversationId,
      direction: line.from === "customer" ? "inbound" : "outbound",
      type: line.type ?? "text",
      body: line.body,
      waMessageId: `wamid.bt.${run}.${msgNo}`,
      status: line.from === "customer" ? "received" : "sent",
      createdAt: new Date(booking!.createdAt.getTime() + line.plusSeconds * 1000),
    });
  }
}

test("create_booking only HOLDS the time, and asks for Confirm buttons under a booking summary", async () => {
  const presentation = createPresentation();
  const res = await tools(shop, chat, presentation).book(
    { serviceId: haircut, date: TUE, time: "09:00" },
    opts,
  );
  assert.equal(res.ok, true);
  assert.equal(res.held, true);
  assert.equal(res.status, "held_waiting_for_customer_yes");
  assert.equal(res.day, "Tuesday 15 December");
  assert.match(res.instruction, /only HELD/);
  assert.match(res.instruction, /confirm_booking only after/);
  assert.deepEqual(presentation.get(), { kind: "confirm", subject: "booking" });
  const [row] = await db.select().from(bookings).where(eq(bookings.id, res.bookingId));
  assert.equal(row!.status, "pending");
});

test("confirm_booking refuses until the customer has seen the summary and said an explicit yes", async () => {
  const [hold] = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.clientId, shop), eq(bookings.startsAt, zonedTime(TUE, 9 * 60, KHI))));
  const t = tools(shop, chat);

  const early = await t.confirm({ bookingId: hold!.id }, opts);
  assert.equal(early.ok, false);
  assert.match(early.error, /not seen the booking summary/);

  await talkAfterHold(chat, hold!.id, [
    { from: "assistant", body: "Haircut Tuesday 09:00, confirm?", plusSeconds: 1 },
  ]);
  assert.match((await t.confirm({ bookingId: hold!.id }, opts)).error, /not answered since/);

  await talkAfterHold(chat, hold!.id, [
    { from: "customer", body: "can you do later?", plusSeconds: 2 },
  ]);
  assert.match((await t.confirm({ bookingId: hold!.id }, opts)).error, /explicit yes/);

  await talkAfterHold(chat, hold!.id, [
    { from: "customer", body: "yes", type: "audio", plusSeconds: 3 },
  ]);
  assert.match((await t.confirm({ bookingId: hold!.id }, opts)).error, /voice note/);
  assert.equal(
    (await db.select().from(bookings).where(eq(bookings.id, hold!.id)))[0]!.status,
    "pending",
  );

  await talkAfterHold(chat, hold!.id, [{ from: "customer", body: "Yes, confirm", plusSeconds: 4 }]);
  const done = await t.confirm({ bookingId: hold!.id }, opts);
  assert.equal(done.ok, true);
  assert.equal(done.confirmed, true);
  assert.deepEqual(
    [done.service, done.day, done.startsAt],
    ["Haircut", "Tuesday 15 December", "09:00"],
  );
  assert.equal(
    (await db.select().from(bookings).where(eq(bookings.id, hold!.id)))[0]!.status,
    "confirmed",
  );

  const again = await t.confirm({ bookingId: hold!.id }, opts);
  assert.equal(again.alreadyConfirmed, true);
});

test("asking to book a time that is already confirmed does not ask for confirmation again", async () => {
  const presentation = createPresentation();
  const res = await tools(shop, chat, presentation).book(
    { serviceId: haircut, date: TUE, time: "09:00" },
    opts,
  );
  assert.equal(res.held, false);
  assert.equal(res.status, "confirmed");
  assert.equal(presentation.get(), null);
});

test("my_bookings lists this customer's own bookings with ids, and nobody else's", async () => {
  const mine = await tools(shop, chat).mine({}, opts);
  assert.equal(mine.ok, true);
  const tue = mine.bookings.find((b: Reply) => b.date === TUE);
  assert.ok(tue);
  assert.deepEqual(
    [tue.service, tue.day, tue.startsAt, tue.status],
    ["Haircut", "Tuesday 15 December", "09:00", "confirmed"],
  );
  assert.match(tue.bookingId, /^[0-9a-f-]{36}$/);

  const theirs = await tools(shop, chat2).mine({}, opts);
  assert.ok(!theirs.bookings.some((b: Reply) => b.bookingId === tue.bookingId));
});

test("a customer can cancel their own booking but not someone else's", async () => {
  const mine = await tools(shop, chat).mine({}, opts);
  const tue = mine.bookings.find((b: Reply) => b.date === TUE);

  const stranger = await tools(shop, chat2).cancel({ bookingId: tue.bookingId }, opts);
  assert.equal(stranger.ok, false);
  assert.equal(
    (await db.select().from(bookings).where(eq(bookings.id, tue.bookingId)))[0]!.status,
    "confirmed",
  );

  const gone = await tools(shop, chat).cancel({ bookingId: tue.bookingId }, opts);
  assert.equal(gone.ok, true);
  assert.equal(gone.cancelled, true);
  assert.equal(
    (await db.select().from(bookings).where(eq(bookings.id, tue.bookingId)))[0]!.status,
    "cancelled",
  );

  const twice = await tools(shop, chat).cancel({ bookingId: tue.bookingId }, opts);
  assert.equal(twice.alreadyCancelled, true);

  // The time is free again for anyone.
  const slots = await tools(shop, chat2).check({ serviceId: haircut, date: TUE }, opts);
  assert.ok(slots.times.includes("09:00"));
});

test("a hold nobody confirms runs out, and the model is told to start again", async () => {
  const res = await tools(shop, chat2).book({ serviceId: haircut, date: TUE, time: "10:30" }, opts);
  assert.equal(res.held, true);
  await db.execute(
    dsql`update bookings set created_at = now() - interval '31 minutes' where id = ${res.bookingId}`,
  );
  await talkAfterHold(chat2, res.bookingId, [
    { from: "assistant", body: "confirm?", plusSeconds: 1 },
    { from: "customer", body: "yes", plusSeconds: 2 },
  ]);
  const late = await tools(shop, chat2).confirm({ bookingId: res.bookingId }, opts);
  assert.equal(late.ok, false);
  assert.match(late.error, /hold ran out/);
  // And the time is already free for someone else.
  const slots = await tools(shop, chat).check({ serviceId: haircut, date: TUE }, opts);
  assert.ok(slots.times.includes("10:30"));
});
