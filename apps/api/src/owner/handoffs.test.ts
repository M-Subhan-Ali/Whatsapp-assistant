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
  phoneNumbers,
} from "@app/db";
import { createApp } from "../app.ts";
import { decodeHandoffCursor, encodeHandoffCursor } from "./handoffs.ts";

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
const chat: Record<string, string> = {};
const handoff: Record<string, string> = {};
let n = 0;

async function flag(
  key: string,
  clientId: string,
  phoneId: string,
  name: string | null,
  o: {
    reason: "complaint" | "refund" | "requested_person" | "other";
    note?: string;
    createdAt: Date;
    resolvedAt?: Date;
    chatState: "browsing" | "handed_off";
    lastText?: string;
  },
) {
  n += 1;
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: `92300${String(n).padStart(7, "0")}`, name })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cu!.id, phoneNumberId: phoneId, state: o.chatState })
    .returning({ id: conversations.id });
  chat[key] = cv!.id;
  if (o.lastText) {
    await db.insert(messages).values({
      clientId,
      conversationId: cv!.id,
      direction: "inbound",
      body: o.lastText,
      waMessageId: `wamid.handoffpage.${run}.${n}`,
    });
  }
  const [h] = await db
    .insert(handoffs)
    .values({
      clientId,
      conversationId: cv!.id,
      reason: o.reason,
      note: o.note,
      createdAt: o.createdAt,
      status: o.resolvedAt ? "resolved" : "open",
      resolvedAt: o.resolvedAt,
    })
    .returning({ id: handoffs.id });
  handoff[key] = h!.id;
}

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "Shop", slug: `hp-shop-${run}`, businessType: "test" },
      { name: "Rival", slug: `hp-rival-${run}`, businessType: "test" },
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
  const phones = await db
    .insert(phoneNumbers)
    .values([
      { clientId: shop, waPhoneNumberId: `wa-hp-shop-${run}`, displayNumber: "+920000000081" },
      { clientId: rival, waPhoneNumberId: `wa-hp-rival-${run}`, displayNumber: "+920000000082" },
    ])
    .returning({ id: phoneNumbers.id });
  const phone = phones[0]!.id;

  await flag("refund", shop, phone, "Ali", {
    reason: "refund",
    note: "wants money back for the cold food",
    createdAt: ago(30),
    chatState: "handed_off",
    lastText: "mujhe refund chahiye",
  });
  await flag("complaint", shop, phone, "Sara", {
    reason: "complaint",
    createdAt: ago(120),
    chatState: "handed_off",
    lastText: "khana kharab tha",
  });
  await flag("evil", shop, phone, '<img src=x onerror="alert(1)">', {
    reason: "other",
    note: "<script>steal()</script>",
    createdAt: ago(10),
    chatState: "handed_off",
    lastText: "<b>hello</b>",
  });
  await flag("returned", shop, phone, "Returned", {
    reason: "complaint",
    createdAt: ago(300),
    resolvedAt: ago(250),
    chatState: "browsing",
  });
  await flag("kept", shop, phone, "Kept", {
    reason: "requested_person",
    createdAt: ago(200),
    resolvedAt: ago(180),
    chatState: "handed_off",
  });
  await flag("rivals", rival, phones[1]!.id, "Rival Customer", {
    reason: "refund",
    createdAt: ago(15),
    chatState: "handed_off",
    lastText: "secret rival message",
  });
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

const resolve = (
  id: string,
  form: Record<string, string>,
  token: string,
  headers: Record<string, string> = SAME_SITE,
) =>
  app.request(`/owner/handoffs/${id}/resolve`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `session=${token}`,
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });

const statusOf = async (key: string) =>
  (await db.select().from(handoffs).where(eq(handoffs.id, handoff[key]!)))[0]!.status;
const stateOf = async (key: string) =>
  (await db.select().from(conversations).where(eq(conversations.id, chat[key]!)))[0]!.state;

test("the Handoffs screen needs a login", async () => {
  assert.equal((await app.request("/owner/handoffs")).status, 302);
  assert.equal(
    (
      await app.request(`/owner/handoffs/${handoff.refund}/resolve`, {
        method: "POST",
        headers: SAME_SITE,
      })
    ).status,
    302,
  );
});

test("open handoffs show who, why, how long, the note and the customer's last message", async () => {
  const page = await (await getPage("/owner/handoffs", await login("owner"))).text();
  assert.match(page, /<h1>Handoffs<\/h1>/);
  assert.match(page, /Ali/);
  assert.match(page, /Refund request/);
  assert.match(page, /wants money back for the cold food/);
  assert.match(page, /Customer's last message: “mujhe refund chahiye”/);
  assert.match(page, /Waiting 30 min/);
  assert.match(page, new RegExp(`href="/owner/chats/${chat.refund}"`));

  // Longest-waiting first: Sara (2 hours) before Ali (30 min) before Evil (10 min).
  assert.ok(page.indexOf("Waiting 2 h") < page.indexOf("Waiting 30 min"));
  assert.ok(page.indexOf("Waiting 30 min") < page.indexOf("Waiting 10 min"));

  // Closed ones are on the other tab.
  assert.doesNotMatch(page, /Returned/);
  assert.match(page, /Open <span class="muted">\(3\)<\/span>/);
  assert.match(page, /Resolved <span class="muted">\(2\)<\/span>/);
});

test("each open handoff offers both ways to close it, and a link to the chat", async () => {
  const page = await (await getPage("/owner/handoffs", await login("owner"))).text();
  assert.match(page, /Open chat/);
  assert.match(page, /Handled · assistant takes over again/);
  assert.match(page, /Handled · I will keep the chat/);
  assert.match(page, /name="how" value="return"/);
  assert.match(page, /name="how" value="keep"/);
});

test("the Resolved tab shows how long each took, and flags chats still with the owner", async () => {
  const page = await (
    await getPage("/owner/handoffs?status=resolved", await login("owner"))
  ).text();
  assert.match(page, /Returned/);
  assert.match(page, /Resolved\s+4 h ago,\s*after\s+50 min/);
  assert.match(page, /Kept/);
  assert.match(page, /This chat is still with you/);
  assert.doesNotMatch(page, /Handled · assistant takes over again/); // nothing left to close
  assert.doesNotMatch(page, /Waiting/);
});

test("an unknown tab falls back to Open", async () => {
  const page = await (
    await getPage("/owner/handoffs?status=%3Cscript%3E", await login("owner"))
  ).text();
  assert.match(page, /aria-current="page"[^>]*>Open/);
  assert.doesNotMatch(page, /<script>/);
});

test("closing it and returning the chat brings the assistant back", async () => {
  const token = await login("owner");
  const res = await resolve(handoff.complaint!, { how: "return" }, token);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/owner/handoffs?status=open&msg=returned");
  assert.equal(await statusOf("complaint"), "resolved");
  assert.equal(await stateOf("complaint"), "browsing");

  const page = await (await getPage("/owner/handoffs?msg=returned", token)).text();
  assert.match(page, /the assistant is answering this customer again/i);
  assert.match(page, /Open <span class="muted">\(2\)<\/span>/);
});

test("closing it but keeping the chat leaves the assistant quiet", async () => {
  const token = await login("owner");
  const res = await resolve(handoff.refund!, { how: "keep" }, token);
  assert.equal(res.headers.get("location"), "/owner/handoffs?status=open&msg=kept");
  assert.equal(await statusOf("refund"), "resolved");
  assert.equal(await stateOf("refund"), "handed_off");

  const page = await (await getPage("/owner/handoffs?msg=kept", token)).text();
  assert.match(page, /the chat stays with you/i);
});

test("a late second click is refused kindly and changes nothing", async () => {
  const token = await login("owner");
  const res = await resolve(handoff.refund!, { how: "return" }, token);
  assert.equal(res.headers.get("location"), "/owner/handoffs?status=open&msg=already_resolved");
  assert.equal(await stateOf("refund"), "handed_off"); // the earlier "keep" choice stands
  const page = await (await getPage("/owner/handoffs?msg=already_resolved", token)).text();
  assert.match(page, /Someone already closed that one/);
});

test("staff can close handoffs too", async () => {
  const token = await login("staff");
  const res = await resolve(handoff.evil!, { how: "keep" }, token);
  assert.equal(res.headers.get("location"), "/owner/handoffs?status=open&msg=kept");
  assert.equal(await statusOf("evil"), "resolved");
});

test("junk in the form is refused without changing anything", async () => {
  const token = await login("owner");
  const junk: Record<string, string>[] = [{}, { how: "bogus" }, { how: "<script>" }];
  for (const form of junk) {
    const res = await resolve(handoff.returned!, form, token);
    assert.equal(res.headers.get("location"), "/owner/handoffs?status=open&msg=not_found");
  }
  const bad = await resolve("not-a-uuid", { how: "return" }, token);
  assert.equal(bad.headers.get("location"), "/owner/handoffs?status=open&msg=not_found");
});

test("a forged form from another website cannot close a handoff", async () => {
  const token = await login("owner");
  const res = await resolve(handoff.rivals!, { how: "return" }, token, {
    host: "localhost",
    origin: "https://evil.example",
  });
  assert.equal(res.status, 403);
  assert.equal(await statusOf("rivals"), "open");
});

test("customer-supplied names, notes and messages are shown as text, never markup", async () => {
  const page = await (
    await getPage("/owner/handoffs?status=resolved", await login("owner"))
  ).text();
  // The evil handoff was closed above, so it is on this tab now.
  assert.doesNotMatch(page, /<script>steal/);
  assert.doesNotMatch(page, /<img src=x/);
  assert.doesNotMatch(page, /<b>hello<\/b>/);
  assert.match(page, /&lt;script&gt;steal\(\)&lt;\/script&gt;/);
  assert.match(page, /&lt;img src=x/);
});

test("another business's handoffs are invisible and cannot be closed", async () => {
  const token = await login("owner");
  const page = await (await getPage("/owner/handoffs", token)).text();
  assert.doesNotMatch(page, /Rival Customer/);
  assert.doesNotMatch(page, /secret rival message/);

  const res = await resolve(handoff.rivals!, { how: "return" }, token);
  assert.equal(res.headers.get("location"), "/owner/handoffs?status=open&msg=not_found");
  assert.equal(await statusOf("rivals"), "open");
  assert.equal(await stateOf("rivals"), "handed_off");

  const theirs = await (await getPage("/owner/handoffs", await login("rival"))).text();
  assert.match(theirs, /Rival Customer/);
});

test("the navigation and the Today screen link to Handoffs", async () => {
  const token = await login("owner");
  const page = await (await getPage("/owner/handoffs", token)).text();
  assert.match(page, /href="\/owner\/handoffs"\s+aria-current="page"\s*>Handoffs/);
  const today = await (await getPage("/owner", token)).text();
  assert.match(today, /href="\/owner\/handoffs"/);
});

test("paging links round-trip, and a tampered cursor is ignored", () => {
  const cursor = {
    resolvedAt: new Date("2026-12-09T10:00:00.000Z"),
    id: "123e4567-e89b-42d3-a456-426614174000",
  };
  assert.deepEqual(decodeHandoffCursor(encodeHandoffCursor(cursor)), cursor);
  for (const bad of [undefined, "", "junk", "2026-12-09T10:00:00.000Z_nope"]) {
    assert.equal(decodeHandoffCursor(bad), undefined, String(bad));
  }
});
