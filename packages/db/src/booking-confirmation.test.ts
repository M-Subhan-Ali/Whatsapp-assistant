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
  messages,
  phoneNumbers,
} from "./schema.ts";
import { withTenant } from "./tenant.ts";
import {
  HOLD_MINUTES,
  cancelBooking,
  confirmBooking,
  createBooking,
  listBusyRanges,
  listCustomerBookings,
  listHeldForChat,
} from "./bookings.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const isYes = (text: string) => /^(yes|haan|yes, confirm)$/i.test(text.trim());
const NOW = new Date("2026-12-10T08:00:00Z");
const at = (hhmm: string, day = "2026-12-14") => new Date(`${day}T${hhmm}:00Z`);

let a: string;
let b: string;
let serviceA: string;
let n = 0;

type Chat = { conversationId: string; customerId: string; phoneId: string };
let ali: Chat; // a customer of A
let sara: Chat; // another customer of A
let aliSecondChat: Chat; // Ali again, in a second conversation
let theirs: Chat; // a customer of B

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "ConfA", slug: `conf-a-${run}`, businessType: "test" },
      { name: "ConfB", slug: `conf-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  const [svc] = await db
    .insert(knowledgeItems)
    .values({ clientId: a, kind: "service", name: "Haircut", durationMinutes: 60 })
    .returning({ id: knowledgeItems.id });
  serviceA = svc!.id;

  const phone = async (clientId: string) => {
    n += 1;
    const [p] = await db
      .insert(phoneNumbers)
      .values({
        clientId,
        waPhoneNumberId: `wa-conf-${run}-${n}`,
        displayNumber: `+9200000030${n}`,
      })
      .returning({ id: phoneNumbers.id });
    return p!.id;
  };
  const customer = async (clientId: string) => {
    n += 1;
    const [c] = await db
      .insert(customers)
      .values({ clientId, waId: `92305${run.slice(0, 5)}${n}`.slice(0, 15) })
      .returning({ id: customers.id });
    return c!.id;
  };
  const chat = async (clientId: string, customerId: string, phoneId: string): Promise<Chat> => {
    const [conv] = await db
      .insert(conversations)
      .values({ clientId, customerId, phoneNumberId: phoneId })
      .returning({ id: conversations.id });
    return { conversationId: conv!.id, customerId, phoneId };
  };
  const phoneA = await phone(a);
  const aliId = await customer(a);
  ali = await chat(a, aliId, phoneA);
  aliSecondChat = await chat(a, aliId, phoneA);
  sara = await chat(a, await customer(a), phoneA);
  theirs = await chat(b, await customer(b), await phone(b));
});

after(async () => {
  for (const id of [a, b]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

const inA = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, a, fn);

/** A hold for this chat at a time, returning its id and when the database made it. */
async function hold(chat: Chat, start: string, end: string, day = "2026-12-14") {
  const res = await inA((tx) =>
    createBooking(tx, {
      clientId: a,
      conversationId: chat.conversationId,
      serviceId: serviceA,
      startsAt: at(start, day),
      endsAt: at(end, day),
      blockedUntil: at(end, day),
    }),
  );
  assert.ok(res.ok, JSON.stringify(res));
  const [row] = await db.select().from(bookings).where(eq(bookings.id, res.bookingId));
  return { id: row!.id, madeAt: row!.createdAt };
}

let msg = 0;
async function say(
  chat: Chat,
  from: "assistant" | "customer",
  when: Date,
  body: string,
  type = "text",
) {
  msg += 1;
  await db.insert(messages).values({
    clientId: a,
    conversationId: chat.conversationId,
    direction: from === "customer" ? "inbound" : "outbound",
    type,
    body,
    waMessageId: `wamid.conf.${run}.${msg}`,
    status: from === "customer" ? "received" : "sent",
    createdAt: when,
  });
}
const after_ = (madeAt: Date, seconds: number) => new Date(madeAt.getTime() + seconds * 1000);

const confirm = (chat: Chat, bookingId: string) =>
  inA((tx) => confirmBooking(tx, { conversationId: chat.conversationId, bookingId, isYes }));
const statusOf = async (id: string) =>
  (await db.select().from(bookings).where(eq(bookings.id, id)))[0]!.status;

test("a hold cannot be confirmed before the customer has seen the summary", async () => {
  const h = await hold(ali, "09:00", "10:00");
  const res = await confirm(ali, h.id);
  assert.equal(res.ok, false);
  assert.match(res.ok ? "" : res.error, /not seen the booking summary/);
  assert.equal(await statusOf(h.id), "pending");
});

test("nor before they answer, and a yes typed before the summary is not reused", async () => {
  const h = await hold(ali, "11:00", "12:00");
  await say(ali, "customer", after_(h.madeAt, -5), "yes"); // an old yes, before the hold
  await say(ali, "assistant", after_(h.madeAt, 1), "Haircut Monday 11:00, shall I confirm?");
  const res = await confirm(ali, h.id);
  assert.equal(res.ok, false);
  assert.match(res.ok ? "" : res.error, /not answered since/);
  assert.equal(await statusOf(h.id), "pending");
});

test("an answer that is not an explicit yes does not confirm", async () => {
  const h = await hold(ali, "13:00", "14:00");
  await say(ali, "assistant", after_(h.madeAt, 1), "Haircut Monday 13:00, confirm?");
  await say(ali, "customer", after_(h.madeAt, 2), "hmm maybe, what about the afternoon?");
  const res = await confirm(ali, h.id);
  assert.equal(res.ok, false);
  assert.match(res.ok ? "" : res.error, /explicit yes/);
});

test("a spoken yes in a voice note never confirms; a typed one does", async () => {
  const h = await hold(ali, "15:00", "16:00");
  await say(ali, "assistant", after_(h.madeAt, 1), "Haircut Monday 15:00, confirm?");
  await say(ali, "customer", after_(h.madeAt, 2), "yes", "audio");
  const spoken = await confirm(ali, h.id);
  assert.equal(spoken.ok, false);
  assert.match(spoken.ok ? "" : spoken.error, /voice note/);
  assert.equal(await statusOf(h.id), "pending");

  await say(ali, "customer", after_(h.madeAt, 3), "Yes, confirm");
  const typed = await confirm(ali, h.id);
  assert.ok(typed.ok && !typed.already);
  assert.equal(typed.ok && typed.booking.status, "confirmed");
  assert.equal(typed.ok && typed.booking.serviceName, "Haircut");
  assert.equal(await statusOf(h.id), "confirmed");
});

test("confirming twice is harmless", async () => {
  const [row] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.startsAt, at("15:00")));
  const again = await confirm(ali, row!.id);
  assert.ok(again.ok && again.already);
});

test("a hold that ran out cannot be confirmed, and its time is free for someone else", async () => {
  const h = await hold(sara, "09:00", "10:00", "2026-12-15");
  await say(sara, "assistant", after_(h.madeAt, 1), "Haircut Tuesday 09:00, confirm?");
  await say(sara, "customer", after_(h.madeAt, 2), "yes");
  // Time passes: the hold was made over half an hour ago.
  await db
    .update(bookings)
    .set({ createdAt: dsql`now() - make_interval(mins => ${HOLD_MINUTES + 1})` })
    .where(eq(bookings.id, h.id));

  // It no longer blocks the calendar, even before anything tidies it up.
  const busy = await inA((tx) =>
    listBusyRanges(tx, { from: at("00:00", "2026-12-15"), to: at("23:59", "2026-12-15") }),
  );
  assert.equal(busy.length, 0);

  const res = await confirm(sara, h.id);
  assert.equal(res.ok, false);
  assert.match(res.ok ? "" : res.error, /hold ran out/);
  assert.equal(await statusOf(h.id), "cancelled");

  // Someone else can now book that very time.
  const taken = await hold(ali, "09:00", "10:00", "2026-12-15");
  assert.ok(taken.id);
});

test("making a new booking clears an expired hold on the same time first", async () => {
  const old = await hold(sara, "13:00", "14:00", "2026-12-15");
  await db
    .update(bookings)
    .set({ createdAt: dsql`now() - make_interval(mins => ${HOLD_MINUTES + 5})` })
    .where(eq(bookings.id, old.id));
  assert.equal(await statusOf(old.id), "pending"); // not yet tidied
  const fresh = await hold(ali, "13:00", "14:00", "2026-12-15"); // would clash with the database rule
  assert.ok(fresh.id);
  assert.equal(await statusOf(old.id), "cancelled");
});

test("a customer sees their own upcoming bookings across chats, not others', not cancelled ones", async () => {
  const mine = await inA((tx) =>
    listCustomerBookings(tx, { conversationId: aliSecondChat.conversationId, now: NOW }),
  );
  const times = mine.map((m) => m.startsAt.toISOString());
  assert.ok(times.includes(at("15:00").toISOString()), "confirmed one from the other chat");
  assert.ok(times.includes(at("09:00", "2026-12-15").toISOString()));
  assert.ok(mine.every((m) => m.serviceName === "Haircut"));
  assert.deepEqual(times, [...times].sort(), "soonest first");
  // None of Sara's, and nothing in the past.
  const none = await inA((tx) =>
    listCustomerBookings(tx, {
      conversationId: ali.conversationId,
      now: new Date("2027-01-01T00:00:00Z"),
    }),
  );
  assert.deepEqual(none, []);
});

test("only the pending holds of this chat are listed for the assistant", async () => {
  const h = await hold(aliSecondChat, "17:00", "18:00");
  const held = await inA((tx) => listHeldForChat(tx, aliSecondChat.conversationId));
  assert.deepEqual(
    held.map((x) => x.id),
    [h.id],
  );
  assert.deepEqual(await inA((tx) => listHeldForChat(tx, sara.conversationId)), []);
});

test("a customer can cancel their own booking, twice is fine, and the time is freed", async () => {
  const h = await hold(sara, "16:00", "17:00");
  const first = await inA((tx) =>
    cancelBooking(tx, { conversationId: sara.conversationId, bookingId: h.id, now: NOW }),
  );
  assert.ok(first.ok && !first.already);
  const second = await inA((tx) =>
    cancelBooking(tx, { conversationId: sara.conversationId, bookingId: h.id, now: NOW }),
  );
  assert.ok(second.ok && second.already);
  assert.equal(await statusOf(h.id), "cancelled");
  const reuse = await hold(ali, "16:00", "17:00");
  assert.ok(reuse.id);
});

test("a customer cannot cancel someone else's booking, or one that has started", async () => {
  const [alis] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.startsAt, at("15:00")));
  const other = await inA((tx) =>
    cancelBooking(tx, { conversationId: sara.conversationId, bookingId: alis!.id, now: NOW }),
  );
  assert.equal(other.ok, false);
  assert.equal(await statusOf(alis!.id), "confirmed");

  const started = await inA((tx) =>
    cancelBooking(tx, {
      conversationId: ali.conversationId,
      bookingId: alis!.id,
      now: at("15:30"),
    }),
  );
  assert.equal(started.ok, false);
  assert.match(started.ok ? "" : started.error, /already started/);
  assert.equal(await statusOf(alis!.id), "confirmed");

  // A customer of another business cannot even see it.
  const stranger = await withTenant(db, b, (tx) =>
    cancelBooking(tx, { conversationId: theirs.conversationId, bookingId: alis!.id, now: NOW }),
  );
  assert.equal(stranger.ok, false);
});

test("a booking from another business cannot be confirmed through this one", async () => {
  const [alis] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.startsAt, at("15:00")));
  const res = await withTenant(db, b, (tx) =>
    confirmBooking(tx, { conversationId: theirs.conversationId, bookingId: alis!.id, isYes }),
  );
  assert.equal(res.ok, false);
});
