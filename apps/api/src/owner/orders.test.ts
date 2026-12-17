import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { hashPassword } from "@app/core";
import { clients, createDb, createStaffUser, customers, orderItems, orders } from "@app/db";
import { createApp } from "../app.ts";
import { decodeCursor, encodeCursor } from "./orders.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const now = new Date("2026-12-09T10:00:00Z");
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

let shop: string;
let rival: string;
const email = (n: string) => `${n}-${run}@example.com`;
const ids: Record<string, string> = {};

async function addOrder(
  clientId: string,
  customerId: string,
  key: string,
  status: "new" | "preparing" | "ready" | "completed" | "cancelled",
  minutesAgo: number,
  items: [string, number][] = [],
  extra: { notes?: string } = {},
) {
  const [row] = await db
    .insert(orders)
    .values({
      clientId,
      customerId,
      status,
      totalMinor: 90000,
      createdAt: ago(minutesAgo),
      notes: extra.notes,
    })
    .returning({ id: orders.id });
  ids[key] = row!.id;
  if (items.length) {
    await db.insert(orderItems).values(
      items.map(([name, quantity]) => ({
        clientId,
        orderId: row!.id,
        name,
        quantity,
        unitPriceMinor: 45000,
      })),
    );
  }
}

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "Shop", slug: `shop-${run}`, businessType: "test", currency: "PKR" },
      { name: "Rival", slug: `rival-${run}`, businessType: "test" },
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

  const [ali, evil] = await db
    .insert(customers)
    .values([
      { clientId: shop, waId: "923001000101", name: "Ali" },
      { clientId: shop, waId: "923001000102", name: '<script>alert("x")</script>' },
    ])
    .returning({ id: customers.id });
  const [rivalPerson] = await db
    .insert(customers)
    .values({ clientId: rival, waId: "923001000103", name: "Rival Customer" })
    .returning({ id: customers.id });

  await addOrder(shop, ali!.id, "new", "new", 10, [["Chicken Biryani", 2]], { notes: "no onions" });
  await addOrder(shop, ali!.id, "preparing", "preparing", 20, [["Naan", 4]]);
  await addOrder(shop, ali!.id, "ready", "ready", 30);
  await addOrder(shop, evil!.id, "evil", "new", 5, [["<b>bold</b> item", 1]]);
  await addOrder(shop, ali!.id, "done", "completed", 60 * 24);
  await addOrder(shop, ali!.id, "gone", "cancelled", 60 * 48);
  await addOrder(rival, rivalPerson!.id, "rivals", "new", 15, [["Rival Special", 1]]);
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
  return /session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
}

const getPage = (path: string, token: string) =>
  app.request(path, { headers: { cookie: `session=${token}` } });

const press = (
  id: string,
  form: Record<string, string>,
  token: string,
  headers: Record<string, string> = SAME_SITE,
) =>
  app.request(`/owner/orders/${id}/status`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `session=${token}`,
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });

const statusOf = async (key: string) =>
  (await db.select().from(orders).where(eq(orders.id, ids[key]!)))[0]!.status;

// ---------------------------------------------------------------- tests

test("the Orders screen needs a login", async () => {
  const res = await app.request("/owner/orders");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/owner/login");
  assert.equal(
    (await app.request(`/owner/orders/${ids.new}/status`, { method: "POST", headers: SAME_SITE }))
      .status,
    302,
  );
});

test("active orders are listed with customer, items, total and age, oldest first", async () => {
  const token = await login("owner");
  const res = await getPage("/owner/orders", token);
  assert.equal(res.status, 200);
  const page = await res.text();

  assert.match(page, /<h1>Orders<\/h1>/);
  assert.match(page, /Ali/);
  assert.match(page, /2 × Chicken Biryani/);
  assert.match(page, /Rs 900/);
  assert.match(page, /10 min ago/);
  assert.match(page, /Note: no onions/);
  assert.match(page, new RegExp(`Order #${ids.new!.slice(0, 4).toUpperCase()}`));

  // Oldest first: ready (30 min) before preparing (20) before the new ones (10, 5).
  const at = (text: string) => page.indexOf(text);
  assert.ok(at("30 min ago") < at("20 min ago"));
  assert.ok(at("20 min ago") < at("10 min ago"));
  assert.ok(at("10 min ago") < at("5 min ago"));

  // Finished orders are on other tabs.
  assert.doesNotMatch(page, /1 day ago/);
});

test("the tabs show how many orders each holds", async () => {
  const page = await (await getPage("/owner/orders", await login("owner"))).text();
  assert.match(page, /Active <span class="muted">\(4\)<\/span>/);
  assert.match(page, /Completed <span class="muted">\(1\)<\/span>/);
  assert.match(page, /Cancelled <span class="muted">\(1\)<\/span>/);
  assert.match(page, /All <span class="muted">\(6\)<\/span>/);
});

test("the other tabs show their own orders, and an unknown tab falls back to Active", async () => {
  const token = await login("owner");
  const done = await (await getPage("/owner/orders?filter=completed", token)).text();
  assert.match(done, /1 day ago/);
  assert.doesNotMatch(done, /Start preparing/); // finished orders have no buttons

  const all = await (await getPage("/owner/orders?filter=all", token)).text();
  assert.match(all, /2 days ago/);
  assert.match(all, /10 min ago/);

  const bogus = await (await getPage("/owner/orders?filter=%3Cscript%3E", token)).text();
  assert.match(bogus, /aria-current="page"[^>]*>Active/);
  assert.doesNotMatch(bogus, /<script>/);
});

test("each order offers only the moves that make sense for its stage", async () => {
  const page = await (await getPage("/owner/orders", await login("owner"))).text();
  assert.match(page, /Start preparing/); // new orders
  assert.match(page, /Mark ready/); // preparing
  assert.match(page, /Mark completed/); // ready
  assert.match(page, /Cancel order…/);
  assert.match(page, /Yes, cancel this order/);
  assert.doesNotMatch(page, /Reopen/); // nothing goes backwards
});

test("pressing a button moves the order and says so", async () => {
  const token = await login("owner");
  const res = await press(ids.new!, { from: "new", to: "preparing", filter: "active" }, token);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/owner/orders?filter=active&msg=ok");
  assert.equal(await statusOf("new"), "preparing");

  const page = await (await getPage("/owner/orders?filter=active&msg=ok", token)).text();
  assert.match(page, /Order updated\./);
});

test("staff can move orders along too", async () => {
  const token = await login("staff");
  const res = await press(ids.ready!, { from: "ready", to: "completed", filter: "active" }, token);
  assert.equal(res.headers.get("location"), "/owner/orders?filter=active&msg=ok");
  assert.equal(await statusOf("ready"), "completed");
});

test("a button pressed on an out-of-date page is refused kindly, and changes nothing", async () => {
  const token = await login("owner");
  // The page still shows this order as "preparing", but it was completed a moment ago.
  const res = await press(ids.ready!, { from: "ready", to: "cancelled", filter: "active" }, token);
  assert.match(res.headers.get("location")!, /msg=not_allowed|msg=stale/);
  assert.equal(await statusOf("ready"), "completed");

  const stale = await press(
    ids.preparing!,
    { from: "new", to: "cancelled", filter: "active" },
    token,
  );
  assert.equal(stale.headers.get("location"), "/owner/orders?filter=active&msg=stale");
  assert.equal(await statusOf("preparing"), "preparing");

  const page = await (await getPage("/owner/orders?msg=stale", token)).text();
  assert.match(page, /Someone else already changed that order/);
});

test("skipping a stage or going backwards is refused", async () => {
  const token = await login("owner");
  const skip = await press(ids.evil!, { from: "new", to: "completed", filter: "active" }, token);
  assert.equal(skip.headers.get("location"), "/owner/orders?filter=active&msg=not_allowed");
  const back = await press(ids.done!, { from: "completed", to: "new", filter: "all" }, token);
  assert.equal(back.headers.get("location"), "/owner/orders?filter=all&msg=not_allowed");
  assert.equal(await statusOf("evil"), "new");
  assert.equal(await statusOf("done"), "completed");
});

test("junk in the form is refused without touching anything", async () => {
  const token = await login("owner");
  const bad: Record<string, string>[] = [
    {},
    { from: "new" },
    { from: "bogus", to: "preparing" },
    { from: "new", to: "<script>" },
  ];
  for (const form of bad) {
    const res = await press(ids.evil!, form, token);
    assert.equal(res.status, 303);
    assert.match(res.headers.get("location")!, /msg=not_allowed/);
  }
  const notAnId = await press("not-a-uuid", { from: "new", to: "preparing" }, token);
  assert.match(notAnId.headers.get("location")!, /msg=not_allowed/);
  assert.equal(await statusOf("evil"), "new");
});

test("a forged form from another website cannot change an order", async () => {
  const token = await login("owner");
  const res = await press(ids.evil!, { from: "new", to: "cancelled" }, token, {
    host: "localhost",
    origin: "https://evil.example",
  });
  assert.equal(res.status, 403);
  assert.equal(await statusOf("evil"), "new");
});

test("the redirect target and message are fixed texts, never taken from the request", async () => {
  const token = await login("owner");
  const res = await press(
    ids.evil!,
    { from: "new", to: "preparing", filter: "https://evil.example" },
    token,
  );
  assert.equal(res.headers.get("location"), "/owner/orders?filter=active&msg=ok");
  assert.equal(await statusOf("evil"), "preparing");

  const page = await (
    await getPage("/owner/orders?msg=%3Cscript%3Ealert(1)%3C/script%3E", token)
  ).text();
  assert.doesNotMatch(page, /<script>alert/);
  assert.doesNotMatch(page, /role="status"/); // an unknown message code shows nothing
});

test("names and items from customers are shown as text, never as markup", async () => {
  const page = await (await getPage("/owner/orders?filter=all", await login("owner"))).text();
  assert.doesNotMatch(page, /<script>alert/);
  assert.doesNotMatch(page, /<b>bold<\/b>/);
  assert.match(page, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.match(page, /&lt;b&gt;bold&lt;\/b&gt; item/);
});

test("another business's orders are invisible and cannot be changed", async () => {
  const token = await login("owner");
  const page = await (await getPage("/owner/orders?filter=all", token)).text();
  assert.doesNotMatch(page, /Rival Customer/);
  assert.doesNotMatch(page, /Rival Special/);

  const res = await press(ids.rivals!, { from: "new", to: "cancelled", filter: "active" }, token);
  assert.equal(res.headers.get("location"), "/owner/orders?filter=active&msg=not_found");
  assert.equal(await statusOf("rivals"), "new");

  // And they see only their own.
  const theirs = await (await getPage("/owner/orders", await login("rival"))).text();
  assert.match(theirs, /Rival Special/);
  assert.doesNotMatch(theirs, /Chicken Biryani/);
});

test("the navigation links to Orders, and the Today screen links to it too", async () => {
  const token = await login("owner");
  const today = await (await getPage("/owner", token)).text();
  assert.match(today, /href="\/owner\/orders"/);
  const page = await (await getPage("/owner/orders", token)).text();
  assert.match(page, /href="\/owner\/orders"\s+aria-current="page"\s*>Orders/);
});

test("paging links round-trip, and a tampered cursor is ignored", () => {
  const cursor = {
    createdAt: new Date("2026-12-09T10:00:00.000Z"),
    id: "123e4567-e89b-42d3-a456-426614174000",
  };
  assert.deepEqual(decodeCursor(encodeCursor(cursor)), cursor);
  for (const bad of [
    undefined,
    "",
    "garbage",
    "2026-12-09T10:00:00.000Z_nope",
    "x_123e4567-e89b-42d3-a456-426614174000",
  ]) {
    assert.equal(decodeCursor(bad), undefined, String(bad));
  }
});
