import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { hashPassword } from "@app/core";
import {
  clients,
  conversations,
  createDb,
  createStaffUser,
  customers,
  messages,
  phoneNumbers,
} from "@app/db";
import { createApp } from "../app.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const PASSWORD = "a-long-good-password";
const SAME_SITE = { host: "localhost", origin: "http://localhost" };

const app = createApp({
  owner: { db, secureCookies: false },
  verifyToken: "t",
  appSecret: "s",
  ingest: async () => {},
  ingestStatuses: async () => {},
  resolveTenant: async () => null,
});

let shop: string;
let rival: string;
let conversationId: string;
let token: string;
let rivalToken: string;
let n = 0;

async function login(email: string): Promise<string> {
  const res = await app.request("/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: new URLSearchParams({ email, password: PASSWORD }).toString(),
  });
  return /session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
}

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "LiveShop", slug: `live-shop-${run}`, businessType: "test" },
      { name: "LiveRival", slug: `live-rival-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  shop = rows[0]!.id;
  rival = rows[1]!.id;

  const [phone] = await db
    .insert(phoneNumbers)
    .values({ clientId: shop, waPhoneNumberId: `wa-live-${run}`, displayNumber: "+920000000051" })
    .returning({ id: phoneNumbers.id });
  const [customer] = await db
    .insert(customers)
    .values({ clientId: shop, waId: "923001230051", name: "Ali" })
    .returning({ id: customers.id });
  const [conv] = await db
    .insert(conversations)
    .values({ clientId: shop, customerId: customer!.id, phoneNumberId: phone!.id })
    .returning({ id: conversations.id });
  conversationId = conv!.id;

  const passwordHash = await hashPassword(PASSWORD);
  await createStaffUser(db, {
    clientId: shop,
    email: `live-${run}@example.com`,
    role: "owner",
    passwordHash,
  });
  await createStaffUser(db, {
    clientId: rival,
    email: `live-rival-${run}@example.com`,
    role: "owner",
    passwordHash,
  });
  token = await login(`live-${run}@example.com`);
  rivalToken = await login(`live-rival-${run}@example.com`);
});

after(async () => {
  for (const cid of [shop, rival]) await db.delete(clients).where(eq(clients.id, cid));
  await sql.end();
});

const get = (path: string, session: string) =>
  app.request(path, { headers: { cookie: `session=${session}` } });
const pulse = async (session: string) =>
  ((await (await get("/owner/pulse", session)).json()) as { marker: string }).marker;

test("the pulse needs a login", async () => {
  const res = await app.request("/owner/pulse");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/owner/login");
});

test("the live script is served as JavaScript, and the page policy allows only our own scripts", async () => {
  const res = await app.request("/owner/live.js");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /javascript/);
  assert.match(await res.text(), /owner\/pulse/);
  const policy = res.headers.get("content-security-policy") ?? "";
  assert.match(policy, /script-src 'self'/);
  assert.doesNotMatch(policy, /script-src[^;]*unsafe-inline/);
});

test("the pulse changes when something happens in this business, and only this one", async () => {
  const mine = await pulse(token);
  const theirs = await pulse(rivalToken);
  assert.match(mine, /^[0-9a-f]{32}$/);
  assert.equal(await pulse(token), mine, "stable while quiet");

  n += 1;
  await db.insert(messages).values({
    clientId: shop,
    conversationId,
    direction: "inbound",
    waMessageId: `wamid.live.${run}.${n}`,
    type: "text",
    body: "hello",
  });

  assert.notEqual(await pulse(token), mine);
  assert.equal(await pulse(rivalToken), theirs);
});

test("live screens carry the marker they were drawn with and load the script", async () => {
  const marker = await pulse(token);
  for (const path of [
    "/owner",
    "/owner/orders",
    "/owner/chats",
    `/owner/chats/${conversationId}`,
    "/owner/handoffs",
    "/owner/bookings",
  ]) {
    const res = await get(path, token);
    assert.equal(res.status, 200, path);
    const page = await res.text();
    assert.ok(page.includes(`<main data-live="${marker}">`), `${path} marker`);
    assert.ok(page.includes('<script src="/owner/live.js" defer></script>'), `${path} script`);
  }
});

test("screens with forms to fill in are not live", async () => {
  for (const path of ["/owner/menu", "/owner/settings", "/owner/account"]) {
    const res = await get(path, token);
    assert.equal(res.status, 200, path);
    const page = await res.text();
    assert.ok(!page.includes("data-live"), `${path} has no marker`);
    assert.ok(!page.includes("live.js"), `${path} has no script`);
  }
});
