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
  type OutboundJob,
} from "@app/db";
import { createApp } from "../app.ts";
import { decodeChatCursor, encodeChatCursor } from "./chats.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const now = new Date("2026-12-09T10:00:00Z"); // 15:00 in Karachi
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const PASSWORD = "a-long-good-password";
const SAME_SITE = { host: "localhost", origin: "http://localhost" };

const queued: OutboundJob[] = [];
let failEnqueue = false;

const build = (withQueue: boolean) =>
  createApp({
    owner: {
      db,
      secureCookies: false,
      now: () => now,
      enqueueOutbound: withQueue
        ? async (job) => {
            if (failEnqueue) throw new Error("queue down");
            queued.push(job);
          }
        : undefined,
    },
    verifyToken: "t",
    appSecret: "s",
    ingest: async () => {},
    ingestStatuses: async () => {},
    resolveTenant: async () => null,
  });
const app = build(true);
const appNoQueue = build(false);

let shop: string;
let rival: string;
const email = (n: string) => `${n}-${run}@example.com`;
const chat: Record<string, string> = {};
let n = 0;

async function startChat(
  key: string,
  clientId: string,
  phoneId: string,
  name: string | null,
  extra: { state?: "browsing" | "handed_off"; lastInboundAt?: Date } = {},
) {
  n += 1;
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: `92300${String(n).padStart(7, "0")}`, name })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({
      clientId,
      customerId: cu!.id,
      phoneNumberId: phoneId,
      state: extra.state ?? "browsing",
      lastInboundAt: extra.lastInboundAt ?? null,
    })
    .returning({ id: conversations.id });
  chat[key] = cv!.id;
}

async function say(
  clientId: string,
  key: string,
  direction: "inbound" | "outbound",
  createdAt: Date,
  extra: {
    type?: string;
    body?: string | null;
    transcript?: string;
    sentBy?: string;
    status?: "queued" | "sent" | "delivered" | "read" | "failed" | "received";
    error?: string;
  } = {},
) {
  n += 1;
  await db.insert(messages).values({
    clientId,
    conversationId: chat[key]!,
    direction,
    createdAt,
    waMessageId: `wamid.chatpage.${run}.${n}`,
    type: extra.type ?? "text",
    body: extra.body === undefined ? "hello" : extra.body,
    transcript: extra.transcript,
    sentBy: extra.sentBy ?? (direction === "outbound" ? "assistant" : null),
    status: extra.status ?? (direction === "outbound" ? "sent" : "received"),
    error: extra.error,
  });
}

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "Shop", slug: `chat-shop-${run}`, businessType: "test", timezone: "Asia/Karachi" },
      { name: "Rival", slug: `chat-rival-${run}`, businessType: "test" },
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
      { clientId: shop, waPhoneNumberId: `wa-chat-shop-${run}`, displayNumber: "+920000000061" },
      { clientId: rival, waPhoneNumberId: `wa-chat-rival-${run}`, displayNumber: "+920000000062" },
    ])
    .returning({ id: phoneNumbers.id });
  const phone = phones[0]!.id;

  // A customer waiting for a reply, in a chat the assistant is handling.
  await startChat("ali", shop, phone, "Ali", { lastInboundAt: ago(10) });
  await say(shop, "ali", "inbound", ago(10), { body: "kya time lagega?" });

  // A customer who has been answered.
  await startChat("sara", shop, phone, "Sara", { lastInboundAt: ago(30) });
  await say(shop, "sara", "inbound", ago(30), { body: "salam" });
  await say(shop, "sara", "outbound", ago(29), { body: "Salam! Kya chahiye?" });

  // A chat already with the owner: a complaint, a notice, a voice note and a failed send.
  await startChat("bilal", shop, phone, "Bilal", { state: "handed_off", lastInboundAt: ago(50) });
  await say(shop, "bilal", "inbound", ago(55), { body: "khana kharab tha" });
  await say(shop, "bilal", "outbound", ago(54), {
    type: "notice",
    body: "owner jald reply karenge",
  });
  await say(shop, "bilal", "inbound", ago(50), {
    type: "audio",
    body: null,
    transcript: "mujhe refund chahiye",
  });
  await say(shop, "bilal", "outbound", ago(45), {
    sentBy: "owner",
    body: "Maafi chahte hain",
    status: "failed",
    error: "outside_24h_window",
  });
  await db.insert(handoffs).values({
    clientId: shop,
    conversationId: chat.bilal!,
    reason: "complaint",
    note: "food was cold",
    createdAt: ago(54),
  });

  // Customer text that tries to inject markup.
  await startChat("evil", shop, phone, '<img src=x onerror="alert(1)">', { lastInboundAt: ago(5) });
  await say(shop, "evil", "inbound", ago(5), { body: "<script>steal()</script> hi" });

  // A chat with the owner whose customer last wrote more than 24 hours ago.
  await startChat("old", shop, phone, "Old", { state: "handed_off", lastInboundAt: ago(25 * 60) });
  await say(shop, "old", "inbound", ago(25 * 60), { body: "purani baat" });

  // A customer whose last message is a voice note, and one whose voice note was never transcribed.
  await startChat("voicey", shop, phone, "Voicey", { lastInboundAt: ago(20) });
  await say(shop, "voicey", "inbound", ago(20), {
    type: "audio",
    body: null,
    transcript: "do biryani chahiye",
  });
  await startChat("mute", shop, phone, "Mute", { state: "handed_off", lastInboundAt: ago(2000) });
  await say(shop, "mute", "inbound", ago(2000), { type: "audio", body: null });

  await startChat("rivals", rival, phones[1]!.id, "Rival Customer", { lastInboundAt: ago(3) });
  await say(rival, "rivals", "inbound", ago(3), { body: "secret rival message" });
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

const getPage = (path: string, token: string, a = app) =>
  a.request(path, { headers: { cookie: `session=${token}` } });

const act = (
  path: string,
  token: string,
  form: Record<string, string> = {},
  headers: Record<string, string> = SAME_SITE,
  a = app,
) =>
  a.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `session=${token}`,
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });

const stateOf = async (key: string) =>
  (await db.select().from(conversations).where(eq(conversations.id, chat[key]!)))[0]!.state;
const messagesOf = async (key: string) =>
  db.select().from(messages).where(eq(messages.conversationId, chat[key]!));

// ---------------------------------------------------------------- the list

test("the Chats screens need a login", async () => {
  assert.equal((await app.request("/owner/chats")).status, 302);
  assert.equal((await app.request(`/owner/chats/${chat.ali}`)).status, 302);
  assert.equal(
    (
      await app.request(`/owner/chats/${chat.ali}/take-over`, {
        method: "POST",
        headers: SAME_SITE,
      })
    ).status,
    302,
  );
});

test("by default the list shows chats waiting for a reply, with a preview and a link", async () => {
  const page = await (await getPage("/owner/chats", await login("owner"))).text();
  assert.match(page, /<h1>Chats<\/h1>/);
  assert.match(page, /kya time lagega\?/);
  assert.match(page, /10 min ago/);
  assert.match(page, new RegExp(`href="/owner/chats/${chat.ali}"`));
  assert.match(page, /Waiting/);
  assert.doesNotMatch(page, /Salam! Kya chahiye\?/); // Sara has been answered
});

test("the tabs show their own chats and counts, and the order is most recent first", async () => {
  const token = await login("owner");
  const all = await (await getPage("/owner/chats?filter=all", token)).text();
  assert.match(all, /Salam! Kya chahiye\?/);
  assert.match(all, /Assistant:\s*<\/span>Salam! Kya chahiye\?/); // who spoke last
  assert.match(all, /You:\s*<\/span>Maafi chahte hain/); // Bilal's chat ends with the owner's message

  // Most recent first: Ali (10 min) before Sara (29 min) before Bilal (45 min).
  assert.ok(all.indexOf("kya time lagega") < all.indexOf("Salam! Kya chahiye"));
  assert.ok(all.indexOf("Salam! Kya chahiye") < all.indexOf("Maafi chahte hain"));

  const mine = await (await getPage("/owner/chats?filter=with_owner", token)).text();
  assert.match(mine, /Bilal/);
  assert.match(mine, /With you/);
  assert.doesNotMatch(mine, /kya time lagega/);

  // Waiting: the customer spoke last. Ali, Evil, Old, Voicey and Mute. Not Bilal, whose chat
  // ends with the owner's reply, and not Sara, who was answered.
  assert.match(all, /Waiting for a reply <span class="muted">\(5\)<\/span>/);
  assert.match(all, /With you <span class="muted">\(3\)<\/span>/); // Bilal, Old, Mute
  assert.match(all, /All chats <span class="muted">\(7\)<\/span>/);

  const bogus = await (await getPage("/owner/chats?filter=%3Cscript%3E", token)).text();
  assert.match(bogus, /aria-current="page"[^>]*>Waiting for a reply/);
});

test("a voice note shows what it said, in the list and in the chat", async () => {
  const token = await login("owner");
  const list = await (await getPage("/owner/chats?filter=waiting", token)).text();
  assert.match(list, /\[voice note\] do biryani chahiye/);

  const page = await (await getPage(`/owner/chats/${chat.voicey}`, token)).text();
  assert.match(page, /Voice note:<\/span> “do biryani chahiye”/);
});

test("a voice note that could not be transcribed says so", async () => {
  const page = await (await getPage(`/owner/chats/${chat.mute}`, await login("owner"))).text();
  assert.match(page, /Voice note \(not transcribed\)/);
});

// ---------------------------------------------------------------- one chat

test("a chat shows who said what, in order, with the handoff reason", async () => {
  const page = await (await getPage(`/owner/chats/${chat.bilal}`, await login("owner"))).text();
  assert.match(page, /<strong>Customer<\/strong>/);
  assert.match(page, /khana kharab tha/);
  assert.match(page, /Automatic notice/);
  assert.match(page, /Voice note:<\/span> “mujhe refund chahiye”/);
  assert.match(page, /<strong>You<\/strong>/);
  assert.match(page, /Maafi chahte hain/);
  assert.match(page, /Complaint/); // the handoff banner
  assert.match(page, /food was cold/);
  assert.match(page, /\+92300/);

  // Oldest first.
  assert.ok(page.indexOf("khana kharab tha") < page.indexOf("mujhe refund chahiye"));
  assert.ok(page.indexOf("mujhe refund chahiye") < page.indexOf("Maafi chahte hain"));
});

test("a message that could not be sent says why, in plain words", async () => {
  const page = await (await getPage(`/owner/chats/${chat.bilal}`, await login("owner"))).text();
  assert.match(page, /Not sent: more than 24 hours since the customer last wrote/);
});

test("times are shown in the business's own timezone", async () => {
  const page = await (await getPage(`/owner/chats/${chat.sara}`, await login("owner"))).text();
  // 29 minutes before 10:00 UTC is 09:31 UTC, which is 14:31 in Karachi.
  assert.match(page, /14:31/);
  assert.match(page, /Wed, 9 Dec|Wed 9 Dec/);
});

test("customer-supplied names and messages cannot inject anything", async () => {
  const token = await login("owner");
  const page = await (await getPage(`/owner/chats/${chat.evil}`, token)).text();
  assert.doesNotMatch(page, /<script>steal/);
  assert.doesNotMatch(page, /<img src=x/);
  assert.match(page, /&lt;script&gt;steal\(\)&lt;\/script&gt; hi/);
  assert.match(page, /&lt;img src=x/);
  const list = await (await getPage("/owner/chats?filter=all", token)).text();
  assert.doesNotMatch(list, /<img src=x/);
});

test("an unknown chat, a malformed id or another business's chat is not found", async () => {
  const token = await login("owner");
  assert.equal(
    (await getPage("/owner/chats/00000000-0000-4000-8000-000000000000", token)).status,
    404,
  );
  assert.equal((await getPage("/owner/chats/not-a-uuid", token)).status, 404);
  assert.equal((await getPage(`/owner/chats/${chat.rivals}`, token)).status, 404);
});

test("another business's chats never appear in the list", async () => {
  const token = await login("owner");
  const page = await (await getPage("/owner/chats?filter=all", token)).text();
  assert.doesNotMatch(page, /Rival Customer/);
  assert.doesNotMatch(page, /secret rival message/);
  const theirs = await (await getPage("/owner/chats?filter=all", await login("rival"))).text();
  assert.match(theirs, /secret rival message/);
});

// ---------------------------------------------------------------- taking over and replying

test("until a chat is taken over, there is no reply box, only the take-over button", async () => {
  const page = await (await getPage(`/owner/chats/${chat.ali}`, await login("owner"))).text();
  assert.match(page, /Take over this chat/);
  assert.doesNotMatch(page, /name="text"/);
});

test("a reply is refused before taking over, and nothing is queued or sent", async () => {
  const token = await login("owner");
  const before = queued.length;
  const res = await act(`/owner/chats/${chat.ali}/reply`, token, { text: "hello" });
  assert.equal(res.headers.get("location"), `/owner/chats/${chat.ali}?msg=not_taken_over`);
  assert.equal(queued.length, before);
  assert.equal((await messagesOf("ali")).filter((m) => m.sentBy === "owner").length, 0);
});

test("taking over stops the assistant for this chat, and shows the reply box", async () => {
  const token = await login("owner");
  const res = await act(`/owner/chats/${chat.ali}/take-over`, token);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), `/owner/chats/${chat.ali}?msg=taken#latest`);
  assert.equal(await stateOf("ali"), "handed_off");

  const page = await (await getPage(`/owner/chats/${chat.ali}?msg=taken`, token)).text();
  assert.match(page, /You have taken over this chat/);
  assert.match(page, /name="text"/);
  assert.match(page, /Return to the assistant/);
  assert.match(page, /Taken over by/);

  const again = await act(`/owner/chats/${chat.ali}/take-over`, token);
  assert.equal(again.headers.get("location"), `/owner/chats/${chat.ali}?msg=already#latest`);
});

test("a typed reply is saved as sent by the owner and handed to the send queue", async () => {
  const token = await login("owner");
  queued.length = 0;
  const res = await act(`/owner/chats/${chat.ali}/reply`, token, {
    text: "  Aap ka order 20 minute mein ready hoga.  ",
  });
  assert.equal(res.headers.get("location"), `/owner/chats/${chat.ali}?msg=sent#latest`);

  const mine = (await messagesOf("ali")).filter((m) => m.sentBy === "owner");
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.body, "Aap ka order 20 minute mein ready hoga.");
  assert.equal(mine[0]!.status, "queued");
  assert.deepEqual(queued, [{ clientId: shop, messageId: mine[0]!.id }]);

  const page = await (await getPage(`/owner/chats/${chat.ali}`, token)).text();
  assert.match(page, /<strong>You<\/strong>/);
  assert.match(page, /Aap ka order 20 minute mein ready hoga\./);
  assert.match(page, /queued/); // not delivered yet
});

test("empty and over-long replies are refused", async () => {
  const token = await login("owner");
  queued.length = 0;
  const empty = await act(`/owner/chats/${chat.ali}/reply`, token, { text: "   " });
  assert.equal(empty.headers.get("location"), `/owner/chats/${chat.ali}?msg=empty`);
  const long = await act(`/owner/chats/${chat.ali}/reply`, token, { text: "x".repeat(1001) });
  assert.equal(long.headers.get("location"), `/owner/chats/${chat.ali}?msg=too_long`);
  const missing = await act(`/owner/chats/${chat.ali}/reply`, token, {});
  assert.equal(missing.headers.get("location"), `/owner/chats/${chat.ali}?msg=empty`);
  assert.equal(queued.length, 0);
});

test("more than 24 hours after the customer last wrote, a free reply is not allowed", async () => {
  const token = await login("owner");
  queued.length = 0;
  const res = await act(`/owner/chats/${chat.old}/reply`, token, { text: "hello" });
  assert.equal(res.headers.get("location"), `/owner/chats/${chat.old}?msg=window_closed`);
  assert.equal(queued.length, 0);

  const page = await (await getPage(`/owner/chats/${chat.old}`, token)).text();
  assert.match(page, /more than 24 hours since this customer last wrote/);
  assert.doesNotMatch(page, /name="text"/);
  assert.match(page, /Return to the assistant/); // returning the chat is still possible
});

test("if the send queue is down the owner is told, and the message is not lost", async () => {
  const token = await login("owner");
  failEnqueue = true;
  try {
    const res = await act(`/owner/chats/${chat.ali}/reply`, token, { text: "second message" });
    assert.equal(res.headers.get("location"), `/owner/chats/${chat.ali}?msg=unavailable#latest`);
  } finally {
    failEnqueue = false;
  }
  const saved = (await messagesOf("ali")).filter((m) => m.body === "second message");
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.status, "queued");
});

test("with no send queue configured, replying is unavailable and saves nothing", async () => {
  const token = await login("owner");
  const res = await act(
    `/owner/chats/${chat.ali}/reply`,
    token,
    { text: "ghost" },
    SAME_SITE,
    appNoQueue,
  );
  assert.equal(res.headers.get("location"), `/owner/chats/${chat.ali}?msg=unavailable`);
  assert.equal((await messagesOf("ali")).filter((m) => m.body === "ghost").length, 0);
});

test("returning the chat gives it back to the assistant and ends the handoff", async () => {
  const token = await login("owner");
  const res = await act(`/owner/chats/${chat.ali}/return`, token);
  assert.equal(res.headers.get("location"), `/owner/chats/${chat.ali}?msg=returned`);
  assert.equal(await stateOf("ali"), "browsing");
  const open = (
    await db.select().from(handoffs).where(eq(handoffs.conversationId, chat.ali!))
  ).filter((h) => h.status === "open");
  assert.equal(open.length, 0);

  const page = await (await getPage(`/owner/chats/${chat.ali}`, token)).text();
  assert.match(page, /Take over this chat/);
  assert.doesNotMatch(page, /name="text"/);

  const again = await act(`/owner/chats/${chat.ali}/return`, token);
  assert.equal(again.headers.get("location"), `/owner/chats/${chat.ali}?msg=not_taken_over`);
});

test("staff can take over, reply and return too", async () => {
  const token = await login("staff");
  assert.equal(
    (await act(`/owner/chats/${chat.sara}/take-over`, token)).headers.get("location"),
    `/owner/chats/${chat.sara}?msg=taken#latest`,
  );
  assert.equal(
    (
      await act(`/owner/chats/${chat.sara}/reply`, token, { text: "Salam, main hazir hoon" })
    ).headers.get("location"),
    `/owner/chats/${chat.sara}?msg=sent#latest`,
  );
  assert.equal(
    (await act(`/owner/chats/${chat.sara}/return`, token)).headers.get("location"),
    `/owner/chats/${chat.sara}?msg=returned`,
  );
});

test("forged forms from another website cannot take over, reply or return a chat", async () => {
  const token = await login("owner");
  const evil = { host: "localhost", origin: "https://evil.example" };
  const before = await stateOf("evil");
  for (const action of ["take-over", "reply", "return"]) {
    const res = await act(`/owner/chats/${chat.evil}/${action}`, token, { text: "x" }, evil);
    assert.equal(res.status, 403, action);
  }
  assert.equal(await stateOf("evil"), before);
});

test("another business's chat cannot be taken over, replied to or returned", async () => {
  const token = await login("owner");
  queued.length = 0;
  assert.equal((await act(`/owner/chats/${chat.rivals}/take-over`, token)).status, 404);
  assert.equal((await act(`/owner/chats/${chat.rivals}/reply`, token, { text: "hi" })).status, 404);
  assert.equal(await stateOf("rivals"), "browsing");
  assert.equal(queued.length, 0);
  assert.equal((await messagesOf("rivals")).filter((m) => m.sentBy === "owner").length, 0);
  assert.equal((await act("/owner/chats/not-a-uuid/take-over", token)).status, 404);
});

test("the navigation links to Chats, and the Today screen links to each chat", async () => {
  const token = await login("owner");
  const page = await (await getPage("/owner/chats", token)).text();
  assert.match(page, /href="\/owner\/chats"\s+aria-current="page"\s*>Chats/);
  const today = await (await getPage("/owner", token)).text();
  assert.match(today, /href="\/owner\/chats\/[0-9a-f-]{36}"/);
});

test("paging links round-trip, and a tampered cursor is ignored", () => {
  const cursor = {
    lastAt: new Date("2026-12-09T10:00:00.000Z"),
    id: "123e4567-e89b-42d3-a456-426614174000",
  };
  assert.deepEqual(decodeChatCursor(encodeChatCursor(cursor)), cursor);
  for (const bad of [undefined, "", "junk", "2026-12-09T10:00:00.000Z_nope"]) {
    assert.equal(decodeChatCursor(bad), undefined, String(bad));
  }
});
