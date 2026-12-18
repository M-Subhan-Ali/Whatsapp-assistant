import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { hashPassword } from "@app/core";
import {
  bookings,
  clients,
  conversations,
  createDb,
  createStaffUser,
  customers,
  knowledgeItems,
  phoneNumbers,
} from "@app/db";
import { createApp } from "../app.ts";
import { statusLook, weekRangeLabel } from "./bookings.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
// Wednesday 9 December 2026, 15:00 in Karachi. That week runs Monday 7 to Sunday 13 December.
const now = new Date("2026-12-09T10:00:00Z");
const PASSWORD = "a-long-good-password";
const SAME_SITE = { host: "localhost", origin: "http://localhost" };

const app = createApp({
  owner: { db, secureCookies: false, now: () => now },
  verifyToken: "t",
  appSecret: "s",
  ingest: async () => {},
  ingestStatuses: async () => {},
  resolveTenant: async () => null,
});

let shop: string;
let rival: string;
let convId: string;
const ids: Record<string, string> = {};
const email = (name: string) => `${name}-${run}@example.com`;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "CalShop", slug: `calshop-${run}`, businessType: "salon", timezone: "Asia/Karachi" },
      {
        name: "CalRival",
        slug: `calrival-${run}`,
        businessType: "salon",
        timezone: "Asia/Karachi",
      },
    ])
    .returning({ id: clients.id });
  shop = rows[0]!.id;
  rival = rows[1]!.id;
  const passwordHash = await hashPassword(PASSWORD);
  await createStaffUser(db, { clientId: shop, email: email("owner"), role: "owner", passwordHash });
  await createStaffUser(db, { clientId: shop, email: email("staff"), role: "staff", passwordHash });
  await createStaffUser(db, {
    clientId: rival,
    email: email("rival"),
    role: "owner",
    passwordHash,
  });

  const [phone] = await db
    .insert(phoneNumbers)
    .values({
      clientId: shop,
      waPhoneNumberId: `wa-calshop-${run}`,
      displayNumber: "+920000000601",
    })
    .returning({ id: phoneNumbers.id });
  const person = async (clientId: string, n: number, name: string | null) =>
    (
      await db
        .insert(customers)
        .values({ clientId, waId: `92309${run.slice(0, 5)}${n}`, name })
        .returning({ id: customers.id })
    )[0]!.id;
  const ali = await person(shop, 1, "Ali");
  const nameless = await person(shop, 2, null);
  const evil = await person(shop, 3, '"><script>steal()</script>');
  const theirs = await person(rival, 4, "Rival Customer");
  const [conv] = await db
    .insert(conversations)
    .values({ clientId: shop, customerId: ali, phoneNumberId: phone!.id })
    .returning({ id: conversations.id });
  convId = conv!.id;
  const [svc] = await db
    .insert(knowledgeItems)
    .values({ clientId: shop, kind: "service", name: "Haircut", durationMinutes: 60 })
    .returning({ id: knowledgeItems.id });

  const book = async (
    key: string,
    clientId: string,
    customerId: string,
    day: string,
    from: string,
    to: string,
    over: {
      status?: "pending" | "confirmed" | "cancelled" | "done";
      notes?: string;
      chat?: boolean;
      service?: boolean;
    } = {},
  ) => {
    const [row] = await db
      .insert(bookings)
      .values({
        clientId,
        customerId,
        conversationId: over.chat ? convId : null,
        serviceId: over.service === false ? null : clientId === shop ? svc!.id : null,
        startsAt: new Date(`${day}T${from}:00Z`),
        endsAt: new Date(`${day}T${to}:00Z`),
        blockedUntil: new Date(`${day}T${to}:00Z`),
        status: over.status ?? "confirmed",
        notes: over.notes ?? null,
      })
      .returning({ id: bookings.id });
    ids[key] = row!.id;
  };
  // This week. Times are UTC; Karachi is five hours ahead.
  await book("earlier", shop, ali, "2026-12-09", "07:00", "08:00", {
    chat: true,
    notes: "Short on the sides",
  }); // 12:00 Karachi, started
  await book("later", shop, nameless, "2026-12-09", "11:00", "12:00"); // 16:00 Karachi, not started
  await book("held", shop, nameless, "2026-12-10", "04:00", "05:00", { status: "pending" });
  await book("cancelled", shop, ali, "2026-12-08", "05:00", "06:00", { status: "cancelled" });
  await book("done", shop, ali, "2026-12-07", "05:00", "06:00", { status: "done" });
  await book("evil", shop, evil, "2026-12-11", "05:00", "06:00", {
    notes: "<img src=x onerror=alert(1)>",
  });
  // Next week, and another business's booking this week.
  await book("nextWeek", shop, ali, "2026-12-16", "05:00", "06:00");
  await book("theirs", rival, theirs, "2026-12-09", "09:00", "10:00", { service: false });
});

after(async () => {
  for (const id of [shop, rival]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

async function login(who: string): Promise<string> {
  const res = await app.request("/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: new URLSearchParams({ email: email(who), password: PASSWORD }).toString(),
  });
  return /session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
}
const get = async (path: string, token: string) => {
  const res = await app.request(path, { headers: { cookie: `session=${token}` } });
  return { status: res.status, text: await res.text() };
};
const post = (path: string, form: Record<string, string>, token: string, headers = SAME_SITE) =>
  app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `session=${token}`,
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });
const location = (res: Response) => res.headers.get("location");
const statusOf = async (key: string) =>
  (await db.select().from(bookings).where(eq(bookings.id, ids[key]!)))[0]!.status;

test("the Bookings screen needs a login", async () => {
  assert.equal((await app.request("/owner/bookings")).status, 302);
  const res = await app.request(`/owner/bookings/${ids.later}/cancel`, {
    method: "POST",
    headers: SAME_SITE,
  });
  assert.equal(res.status, 302);
});

test("this week is shown by default: each day with its bookings in order, today marked", async () => {
  const { status, text } = await get("/owner/bookings", await login("owner"));
  assert.equal(status, 200);
  for (const day of ["Monday 7 December", "Wednesday 9 December", "Sunday 13 December"]) {
    assert.ok(text.includes(day), day);
  }
  assert.match(text, /Wednesday 9 December\s*<span class="badge">Today<\/span>/);
  assert.ok(text.includes("7 to 13 December 2026"));
  // Wednesday: 12:00 before 16:00, on Karachi's clock.
  const at = (s: string) => text.indexOf(s);
  assert.ok(at("12:00 to 13:00") > 0 && at("12:00 to 13:00") < at("16:00 to 17:00"));
  assert.match(text, /Haircut/);
  assert.ok(text.includes("Short on the sides"));
  assert.ok(text.includes("Ali"));
  assert.ok(text.includes(`href="/owner/chats/${convId}"`), "a link to the chat it was made in");
  assert.ok(!text.includes("Rival Customer"), "another business's booking");
  assert.ok(!text.includes("2026-12-16"), "next week is not shown");
});

test("each booking says what state it is in", async () => {
  const { text } = await get("/owner/bookings", await login("owner"));
  assert.ok(text.includes("Confirmed"));
  assert.ok(text.includes("Held, waiting for the customer"));
  assert.ok(text.includes("Cancelled"));
  assert.ok(text.includes("Done"));
  assert.equal(statusLook({ status: "pending", holdExpired: true }).label, "Hold expired");
  assert.equal(statusLook({ status: "confirmed", holdExpired: false }).label, "Confirmed");
});

test("a customer with no name is shown by number, and nothing a customer typed can run on the page", async () => {
  const { text } = await get("/owner/bookings", await login("owner"));
  assert.match(text, /\+92309/);
  assert.ok(!text.includes("<script>steal()"));
  assert.ok(!text.includes("<img src=x"));
  assert.ok(text.includes("&lt;script&gt;steal()"));
});

test("other weeks are one click away, any date in a week opens that week, and nonsense opens this one", async () => {
  const token = await login("owner");
  const next = await get("/owner/bookings?week=2026-12-16", token);
  assert.ok(next.text.includes("14 to 20 December 2026"));
  assert.ok(next.text.includes("Wednesday 16 December"));
  assert.ok(!next.text.includes("Short on the sides"));
  assert.match(next.text, /href="\/owner\/bookings\?week=2026-12-07">← Earlier/);
  assert.match(next.text, /href="\/owner\/bookings\?week=2026-12-21">Later →/);

  const midWeek = await get("/owner/bookings?week=2026-12-18", token); // a Friday
  assert.ok(midWeek.text.includes("14 to 20 December 2026"));

  for (const bad of ["banana", "2026-02-30", "'; drop table bookings;--"]) {
    const res = await get(`/owner/bookings?week=${encodeURIComponent(bad)}`, token);
    assert.equal(res.status, 200, bad);
    assert.ok(res.text.includes("7 to 13 December 2026"), bad);
  }
});

test("an empty week says so", async () => {
  const { text } = await get("/owner/bookings?week=2027-03-01", await login("owner"));
  assert.ok(text.includes("no bookings"));
  assert.ok(text.includes("Nothing booked."));
});

test("a week that crosses a month or a year is labelled in full", () => {
  assert.equal(weekRangeLabel("2026-12-28"), "28 December 2026 to 3 January 2027");
  assert.equal(weekRangeLabel("2026-11-30"), "30 November to 6 December 2026");
  assert.equal(weekRangeLabel("2026-12-07"), "7 to 13 December 2026");
});

test("a live booking can be cancelled, a cancelled or finished one offers no buttons", async () => {
  const { text } = await get("/owner/bookings", await login("owner"));
  assert.ok(text.includes(`/owner/bookings/${ids.later}/cancel`));
  assert.ok(text.includes(`/owner/bookings/${ids.held}/cancel`));
  assert.ok(!text.includes(`/owner/bookings/${ids.cancelled}/cancel`));
  assert.ok(!text.includes(`/owner/bookings/${ids.done}/cancel`));
});

test("Mark done is offered only for a confirmed booking that has started", async () => {
  const { text } = await get("/owner/bookings", await login("owner"));
  assert.ok(text.includes(`/owner/bookings/${ids.earlier}/done`));
  assert.ok(!text.includes(`/owner/bookings/${ids.later}/done`), "not started");
  assert.ok(!text.includes(`/owner/bookings/${ids.held}/done`), "not confirmed");
});

test("the owner cancels a booking and lands back on the same week with a message", async () => {
  const token = await login("owner");
  const res = await post(`/owner/bookings/${ids.later}/cancel`, { week: "2026-12-07" }, token);
  assert.equal(res.status, 303);
  assert.equal(location(res), "/owner/bookings?week=2026-12-07&msg=cancelled");
  assert.equal(await statusOf("later"), "cancelled");

  const page = await get(location(res)!, token);
  assert.match(page.text, /Booking cancelled and the time is free again/);
  assert.match(page.text, /has not been told automatically/);

  const again = await post(`/owner/bookings/${ids.later}/cancel`, { week: "2026-12-07" }, token);
  assert.equal(location(again), "/owner/bookings?week=2026-12-07&msg=already_cancelled");
});

test("staff can run the day's bookings too", async () => {
  const token = await login("staff");
  assert.equal((await get("/owner/bookings", token)).status, 200);
  const res = await post(`/owner/bookings/${ids.earlier}/done`, { week: "2026-12-07" }, token);
  assert.equal(location(res), "/owner/bookings?week=2026-12-07&msg=done");
  assert.equal(await statusOf("earlier"), "done");
});

test("marking done is refused for a booking that has not started or was never confirmed", async () => {
  const token = await login("owner");
  const early = await post(`/owner/bookings/${ids.evil}/done`, {}, token);
  assert.equal(location(early), "/owner/bookings?msg=not_started");
  const held = await post(`/owner/bookings/${ids.held}/done`, {}, token);
  assert.equal(location(held), "/owner/bookings?msg=not_confirmed");
  assert.equal(await statusOf("evil"), "confirmed");
  assert.equal(await statusOf("held"), "pending");
});

test("another business's booking cannot be changed, and a bad id is just 'not found'", async () => {
  const token = await login("owner");
  const theirs = await post(`/owner/bookings/${ids.theirs}/cancel`, {}, token);
  assert.equal(location(theirs), "/owner/bookings?msg=not_found");
  assert.equal(await statusOf("theirs"), "confirmed");
  const junk = await post("/owner/bookings/not-a-uuid/cancel", { week: "x" }, token);
  assert.equal(location(junk), "/owner/bookings?msg=not_found");
});

test("a form on another website cannot cancel a booking", async () => {
  const token = await login("owner");
  const res = await post(`/owner/bookings/${ids.nextWeek}/cancel`, {}, token, {
    host: "localhost",
    origin: "https://evil.example",
  });
  assert.equal(res.status, 403);
  assert.equal(await statusOf("nextWeek"), "confirmed");
});

test("the screen refreshes itself like the others, and is in the menu", async () => {
  const { text } = await get("/owner/bookings", await login("owner"));
  assert.match(text, /<main data-live="[0-9a-f]{32}">/);
  assert.ok(text.includes('src="/owner/live.js"'));
  assert.match(text, /href="\/owner\/bookings"\s+aria-current="page"\s*>Bookings</);
});
