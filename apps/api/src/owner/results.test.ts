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
  handoffs,
  messages,
  orders,
  phoneNumbers,
} from "@app/db";
import { createApp } from "../app.ts";
import { parseRange, percent, replyTime } from "./results.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const now = new Date("2026-12-09T10:00:00Z"); // 15:00 in Karachi; that day began 19:00 UTC on the 8th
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

let busy: string;
let quiet: string;
let other: string;
let n = 0;
const email = (name: string) => `${name}-${run}@example.com`;

async function chat(clientId: string, phoneNumberId: string) {
  n += 1;
  const [cust] = await db
    .insert(customers)
    .values({ clientId, waId: `92302${run.slice(0, 5)}${n}`.slice(0, 15) })
    .returning({ id: customers.id });
  const [conv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cust!.id, phoneNumberId })
    .returning({ id: conversations.id });
  return { clientId, customerId: cust!.id, conversationId: conv!.id };
}

async function say(
  c: { clientId: string; conversationId: string },
  from: "customer" | "assistant" | "owner",
  at: string,
) {
  n += 1;
  await db.insert(messages).values({
    clientId: c.clientId,
    conversationId: c.conversationId,
    direction: from === "customer" ? "inbound" : "outbound",
    type: "text",
    body: "x",
    waMessageId: `wamid.resp.${run}.${n}`,
    status: from === "customer" ? "received" : "sent",
    sentBy: from === "customer" ? null : from,
    createdAt: new Date(at),
  });
}

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "RBusy", slug: `rbusy-${run}`, businessType: "test", timezone: "Asia/Karachi" },
      { name: "RQuiet", slug: `rquiet-${run}`, businessType: "test", timezone: "Asia/Karachi" },
      { name: "ROther", slug: `rother-${run}`, businessType: "test", timezone: "Asia/Karachi" },
    ])
    .returning({ id: clients.id });
  busy = rows[0]!.id;
  quiet = rows[1]!.id;
  other = rows[2]!.id;
  const passwordHash = await hashPassword(PASSWORD);
  for (const [clientId, name, role] of [
    [busy, "busy-owner", "owner"],
    [busy, "busy-staff", "staff"],
    [quiet, "quiet-owner", "owner"],
  ] as const) {
    await createStaffUser(db, { clientId, email: email(name), role, passwordHash });
  }

  const phones = await db
    .insert(phoneNumbers)
    .values([
      { clientId: busy, waPhoneNumberId: `wa-rb-${run}`, displayNumber: "+920000000061" },
      { clientId: other, waPhoneNumberId: `wa-ro-${run}`, displayNumber: "+920000000062" },
    ])
    .returning({ id: phoneNumbers.id });

  // Two chats today. The first: answered by the assistant in 30 s, and ordered (Rs 900).
  const one = await chat(busy, phones[0]!.id);
  await say(one, "customer", "2026-12-09T08:00:00Z");
  await say(one, "assistant", "2026-12-09T08:00:30Z");
  await db.insert(orders).values({
    clientId: busy,
    customerId: one.customerId,
    conversationId: one.conversationId,
    totalMinor: 90000,
    currency: "PKR",
    createdAt: new Date("2026-12-09T08:05:00Z"),
  });
  // The second: a complaint, answered by the owner after 2 minutes.
  const two = await chat(busy, phones[0]!.id);
  await say(two, "customer", "2026-12-09T09:00:00Z");
  await say(two, "owner", "2026-12-09T09:02:00Z");
  await db.insert(handoffs).values({
    clientId: busy,
    conversationId: two.conversationId,
    reason: "complaint",
    createdAt: new Date("2026-12-09T09:01:00Z"),
  });

  // Another business, with a big order today that must never appear for Busy.
  const theirs = await chat(other, phones[1]!.id);
  await say(theirs, "customer", "2026-12-09T08:00:00Z");
  await db.insert(orders).values({
    clientId: other,
    customerId: theirs.customerId,
    conversationId: theirs.conversationId,
    totalMinor: 99999900,
    currency: "PKR",
    createdAt: new Date("2026-12-09T08:05:00Z"),
  });
});

after(async () => {
  for (const id of [busy, quiet, other]) await db.delete(clients).where(eq(clients.id, id));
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
const page = async (path: string, token: string) => {
  const res = await app.request(path, { headers: { cookie: `session=${token}` } });
  return { status: res.status, text: await res.text() };
};

test("the Results screen needs a login", async () => {
  assert.equal((await app.request("/owner/results")).status, 302);
});

test("it shows the day's chats, handoff rate, orders, sales and reply times", async () => {
  const { status, text } = await page("/owner/results?range=today", await login("busy-owner"));
  assert.equal(status, 200);
  const tiles = (label: string) =>
    new RegExp(`tile-value">([^<]+)</div>\\s*<div class="tile-label">${label}<`).exec(text)?.[1];
  assert.equal(tiles("Chats"), "2");
  assert.equal(tiles("Handled by the assistant"), "50%");
  assert.equal(tiles("Handoff rate"), "50%");
  assert.equal(tiles("Orders captured"), "1");
  assert.equal(tiles("Chats that became an order"), "50%");
  assert.ok(text.includes("Rs 900"), "sales");
  assert.match(text, /Assistant<\/td>\s*<td><strong>30 s<\/strong>/);
  assert.match(text, /You or your staff<\/td>\s*<td><strong>2 min<\/strong>/);
  assert.match(text, /Complaint: <strong>1<\/strong>/);
  assert.ok(!text.includes("999,999"), "another business's sales never show");
});

test("staff can see Results too, and it is in their menu", async () => {
  const { status, text } = await page("/owner/results", await login("busy-staff"));
  assert.equal(status, 200);
  assert.match(text, /href="\/owner\/results"\s+(aria-current="page"\s+)?>Results</);
});

test("the last 7 days is the default, and an unknown period falls back to it", async () => {
  const token = await login("busy-owner");
  for (const path of ["/owner/results", "/owner/results?range=forever", "/owner/results?range=7"]) {
    const { text } = await page(path, token);
    assert.match(text, /<a\s+href="\/owner\/results\?range=7"\s+aria-current="page"/, path);
  }
  const month = await page("/owner/results?range=30", token);
  assert.match(month.text, /<a\s+href="\/owner\/results\?range=30"\s+aria-current="page"/);
});

test("a business with no activity sees a plain message, not a page of zeros", async () => {
  const { status, text } = await page("/owner/results?range=today", await login("quiet-owner"));
  assert.equal(status, 200);
  assert.match(text, /No chats or orders today yet\./);
  assert.ok(!text.includes('class="tile-value"'));
});

test("percentages and reply times read in plain words", () => {
  assert.equal(percent(1, 3), "33%");
  assert.equal(percent(0, 0), "–");
  assert.equal(replyTime(null), "–");
  assert.equal(replyTime(8.4), "8 s");
  assert.equal(replyTime(120), "2 min");
  assert.equal(replyTime(130), "2 min 10 s");
  assert.equal(replyTime(3900), "1 h 5 min");
  assert.equal(replyTime(7200), "2 h");
  assert.equal(parseRange("today"), 1);
  assert.equal(parseRange("30"), 30);
  assert.equal(parseRange(undefined), 7);
  assert.equal(parseRange("1; drop table"), 7);
});
