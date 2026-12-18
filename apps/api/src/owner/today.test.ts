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
  handoffs,
  messages,
  orderItems,
  orders,
  phoneNumbers,
} from "@app/db";
import { createApp } from "../app.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const now = new Date("2026-12-09T10:00:00Z"); // 15:00 in Karachi
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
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

let busy: string; // a business with plenty going on
let quiet: string; // a business with nothing going on
let other: string; // a different business whose data must never appear
const email = (n: string) => `${n}-${run}@example.com`;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      {
        name: "Busy",
        slug: `busy-${run}`,
        businessType: "test",
        timezone: "Asia/Karachi",
        currency: "PKR",
      },
      { name: "Quiet", slug: `quiet-${run}`, businessType: "test", timezone: "Asia/Karachi" },
      { name: "Other", slug: `other-${run}`, businessType: "test", timezone: "Asia/Karachi" },
    ])
    .returning({ id: clients.id });
  busy = rows[0]!.id;
  quiet = rows[1]!.id;
  other = rows[2]!.id;
  const passwordHash = await hashPassword(PASSWORD);
  await createStaffUser(db, {
    clientId: busy,
    email: email("busy-owner"),
    role: "owner",
    passwordHash,
  });
  await createStaffUser(db, {
    clientId: busy,
    email: email("busy-staff"),
    role: "staff",
    passwordHash,
  });
  await createStaffUser(db, {
    clientId: quiet,
    email: email("quiet-owner"),
    role: "owner",
    passwordHash,
  });

  const phones = await db
    .insert(phoneNumbers)
    .values([
      { clientId: busy, waPhoneNumberId: `wa-busy-${run}`, displayNumber: "+920000000041" },
      { clientId: other, waPhoneNumberId: `wa-other-${run}`, displayNumber: "+920000000042" },
    ])
    .returning({ id: phoneNumbers.id });

  const person = async (clientId: string, name: string | null, n: number) =>
    (
      await db
        .insert(customers)
        .values({ clientId, waId: `923009${String(n).padStart(6, "0")}`, name })
        .returning({ id: customers.id })
    )[0]!.id;

  // ---- the busy business
  const ali = await person(busy, "Ali", 1);
  const evil = await person(busy, '<img src=x onerror="alert(1)">', 2);
  const nameless = await person(busy, null, 3);

  const [order] = await db
    .insert(orders)
    .values({
      clientId: busy,
      customerId: ali,
      status: "new",
      totalMinor: 90000,
      createdAt: ago(10),
    })
    .returning({ id: orders.id });
  await db.insert(orderItems).values([
    {
      clientId: busy,
      orderId: order!.id,
      name: "Chicken Biryani",
      quantity: 2,
      unitPriceMinor: 45000,
    },
  ]);

  const convEvil = (
    await db
      .insert(conversations)
      .values({ clientId: busy, customerId: evil, phoneNumberId: phones[0]!.id })
      .returning({ id: conversations.id })
  )[0]!.id;
  await db.insert(handoffs).values({
    clientId: busy,
    conversationId: convEvil,
    reason: "refund",
    note: "<script>steal()</script> wants money back",
    createdAt: ago(45),
  });
  await db.insert(messages).values({
    clientId: busy,
    conversationId: convEvil,
    direction: "inbound",
    body: "<b>hello?</b> kab aayega",
    createdAt: ago(25),
    waMessageId: `wamid.t.${run}.1`,
  });

  await db.insert(bookings).values({
    clientId: busy,
    customerId: nameless,
    startsAt: new Date("2026-12-09T11:00:00Z"),
    endsAt: new Date("2026-12-09T11:30:00Z"),
    blockedUntil: new Date("2026-12-09T11:30:00Z"),
    status: "confirmed",
    notes: "Haircut",
  });

  // ---- another business, whose people must never show up above
  const secret = await person(other, "Secret Customer", 9);
  await db.insert(orders).values({
    clientId: other,
    customerId: secret,
    status: "new",
    totalMinor: 123456,
    createdAt: ago(5),
  });
});

after(async () => {
  for (const id of [busy, quiet, other]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

async function pageFor(who: string): Promise<{ status: number; html: string }> {
  const login = await app.request("/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: new URLSearchParams({ email: email(who), password: PASSWORD }).toString(),
  });
  const token = /session=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1];
  const res = await app.request("/owner", { headers: { cookie: `session=${token}` } });
  return { status: res.status, html: await res.text() };
}

test("the Today screen shows the day's real orders, handoffs, chats and bookings", async () => {
  const { status, html } = await pageFor("busy-owner");
  assert.equal(status, 200);
  assert.match(html, /<h1>Today<\/h1>/);

  // Orders: who, what, how much, how long ago.
  assert.match(html, /Ali/);
  assert.match(html, /2 x Chicken Biryani/);
  assert.match(html, /Rs 900/);
  assert.match(html, /10 min ago/);

  // The summary tiles.
  assert.match(html, /Sales today/);
  assert.match(html, /1 order/);
  assert.match(html, /New orders/);

  // A handoff and a waiting chat.
  assert.match(html, /Refund request/);
  assert.match(html, /45 min ago/);
  assert.match(html, /waiting 25 min/);
  assert.match(html, /kab aayega/);

  // A booking, shown in the business's own time (11:00 UTC is 16:00 in Karachi).
  assert.match(html, /16:00–16:30/);
  assert.match(html, /Haircut/);
  assert.match(html, /\+923009000003/); // a customer with no name is shown by number
});

test("customer-supplied text cannot inject anything into the page", async () => {
  const { html } = await pageFor("busy-owner");
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>steal/);
  assert.doesNotMatch(html, /<b>hello\?<\/b>/);
  assert.match(html, /&lt;img src=x/);
  assert.match(html, /&lt;script&gt;steal\(\)&lt;\/script&gt;/);
});

test("staff see the Today screen too", async () => {
  const { status, html } = await pageFor("busy-staff");
  assert.equal(status, 200);
  assert.match(html, /\(staff\)/);
  assert.match(html, /2 x Chicken Biryani/);
});

test("a business never sees another business's people or sales", async () => {
  const { html } = await pageFor("busy-owner");
  assert.doesNotMatch(html, /Secret Customer/);
  assert.doesNotMatch(html, /1,234/);

  const q = await pageFor("quiet-owner");
  assert.doesNotMatch(q.html, /Ali/);
  assert.doesNotMatch(q.html, /Secret Customer/);
});

test("a quiet day says so in plain words", async () => {
  const { status, html } = await pageFor("quiet-owner");
  assert.equal(status, 200);
  assert.match(html, /No new orders waiting\./);
  assert.match(html, /Nobody is waiting for you\./);
  assert.match(html, /Every customer has been answered\./);
  assert.match(html, /No bookings today\./);
  assert.match(html, /Rs 0/);
});
