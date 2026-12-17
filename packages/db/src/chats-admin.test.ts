import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, conversations, customers, handoffs, messages, phoneNumbers } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { resumeConversation } from "./handoff.ts";
import {
  countChats,
  getChat,
  listChats,
  MAX_OWNER_REPLY_CHARS,
  sendOwnerReply,
  takeOverChat,
} from "./chats-admin.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const now = new Date("2026-12-09T10:00:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

let a: string;
let b: string;
let phoneA: string;
let phoneB: string;
let n = 0;
const chat: Record<string, string> = {};

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "ChatsA", slug: `chats-a-${run}`, businessType: "test" },
      { name: "ChatsB", slug: `chats-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  const phones = await db
    .insert(phoneNumbers)
    .values([
      { clientId: a, waPhoneNumberId: `wa-chats-a-${run}`, displayNumber: "+920000000051" },
      { clientId: b, waPhoneNumberId: `wa-chats-b-${run}`, displayNumber: "+920000000052" },
    ])
    .returning({ id: phoneNumbers.id });
  phoneA = phones[0]!.id;
  phoneB = phones[1]!.id;
  await seed();
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, a));
  await db.delete(clients).where(eq(clients.id, b));
  await sql.end();
});

async function conversation(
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
  extra: { type?: string; body?: string | null; transcript?: string; sentBy?: string } = {},
) {
  n += 1;
  await db.insert(messages).values({
    clientId,
    conversationId: chat[key]!,
    direction,
    createdAt,
    waMessageId: `wamid.chats.${run}.${n}`,
    type: extra.type ?? "text",
    body: extra.body === undefined ? "hello" : extra.body,
    transcript: extra.transcript,
    sentBy: extra.sentBy ?? (direction === "outbound" ? "assistant" : null),
  });
}

const tenant = <T>(clientId: string, fn: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(db, clientId, fn);

// The conversations used by the tests. Called once the two businesses exist.
async function seed() {
  await conversation("ali", a, phoneA, "Ali");
  await say(a, "ali", "inbound", ago(10), { body: "kya time lagega?" });

  await conversation("sara", a, phoneA, "Sara");
  await say(a, "sara", "inbound", ago(30));
  await say(a, "sara", "outbound", ago(29), { body: "Salam! Kya chahiye?" });

  await conversation("bilal", a, phoneA, "Bilal", { state: "handed_off", lastInboundAt: ago(50) });
  await say(a, "bilal", "inbound", ago(50), { body: "refund chahiye" });
  await say(a, "bilal", "outbound", ago(49), { type: "notice", body: "owner jald reply karenge" });
  await db.insert(handoffs).values({
    clientId: a,
    conversationId: chat.bilal!,
    reason: "refund",
    note: "wants money back",
    createdAt: ago(49),
  });

  await conversation("voice", a, phoneA, null);
  await say(a, "voice", "inbound", ago(5), { type: "audio", body: null, transcript: "ek biryani" });

  await conversation("empty", a, phoneA, "Nobody"); // no messages yet

  await conversation("theirs", b, phoneB, "Rival Customer");
  await say(b, "theirs", "inbound", ago(1), { body: "secret message" });
}

test("chats are listed most recent first, with the last real message", async () => {
  const { chats, next } = await tenant(a, (tx) => listChats(tx, { filter: "all" }));
  assert.deepEqual(
    chats.map((c) => c.customerName),
    [null, "Ali", "Sara", "Bilal"], // the voice-note customer has no name; the empty chat is skipped
  );
  assert.equal(next, null);

  const [voice, ali, sara, bilal] = chats;
  assert.equal(voice!.lastMessage, "[voice note] ek biryani");
  assert.equal(ali!.lastMessage, "kya time lagega?");
  assert.equal(sara!.lastMessage, "Salam! Kya chahiye?");
  assert.equal(sara!.lastDirection, "outbound");
  assert.equal(sara!.lastSentBy, "assistant");
  // A "we will reply soon" notice is not the last real message.
  assert.equal(bilal!.lastMessage, "refund chahiye");
  assert.equal(bilal!.lastDirection, "inbound");
});

test("tabs: waiting means the customer spoke last, with owner means handed off", async () => {
  const waiting = await tenant(a, (tx) => listChats(tx, { filter: "waiting" }));
  assert.deepEqual(waiting.chats.map((c) => c.customerName).sort(), [null, "Ali", "Bilal"].sort());
  assert.ok(waiting.chats.every((c) => c.waiting));

  const withOwner = await tenant(a, (tx) => listChats(tx, { filter: "with_owner" }));
  assert.deepEqual(
    withOwner.chats.map((c) => c.customerName),
    ["Bilal"],
  );
  assert.equal(withOwner.chats[0]!.state, "handed_off");

  assert.deepEqual(await tenant(a, (tx) => countChats(tx)), { all: 4, waiting: 3, with_owner: 1 });
});

test("older chats load a page at a time, without gaps or repeats", async () => {
  const first = await tenant(a, (tx) => listChats(tx, { filter: "all", pageSize: 2 }));
  assert.equal(first.chats.length, 2);
  assert.ok(first.next);
  const second = await tenant(a, (tx) =>
    listChats(tx, { filter: "all", pageSize: 2, before: first.next! }),
  );
  assert.equal(second.chats.length, 2);
  assert.equal(second.next, null);
  const ids = [...first.chats, ...second.chats].map((c) => c.conversationId);
  assert.equal(new Set(ids).size, 4);
});

test("a chat shows its whole transcript in order, including automatic notices", async () => {
  const c = (await tenant(a, (tx) => getChat(tx, chat.bilal!)))!;
  assert.equal(c.customerName, "Bilal");
  assert.equal(c.state, "handed_off");
  assert.deepEqual(
    c.messages.map((m) => m.type),
    ["text", "notice"],
  );
  assert.equal(c.messages[0]!.direction, "inbound");
  assert.equal(c.messages[1]!.sentBy, "assistant");
  assert.equal(c.truncated, false);
  assert.equal(c.openHandoff?.reason, "refund");
  assert.equal(c.openHandoff?.note, "wants money back");

  const voice = (await tenant(a, (tx) => getChat(tx, chat.voice!)))!;
  assert.equal(voice.messages[0]!.transcript, "ek biryani");
  assert.equal(voice.openHandoff, null);
});

test("a very long chat is cut to the latest messages and says so", async () => {
  await conversation("long", a, phoneA, "Long");
  for (let i = 1; i <= 7; i++) await say(a, "long", "inbound", ago(100 - i), { body: `m${i}` });
  const c = (await tenant(a, (tx) => getChat(tx, chat.long!, 5)))!;
  assert.deepEqual(
    c.messages.map((m) => m.body),
    ["m3", "m4", "m5", "m6", "m7"],
  );
  assert.equal(c.truncated, true);
});

test("a chat that does not exist, or belongs to another business, is not found", async () => {
  assert.equal(await tenant(a, (tx) => getChat(tx, "00000000-0000-4000-8000-000000000000")), null);
  assert.equal(await tenant(a, (tx) => getChat(tx, chat.theirs!)), null);
});

test("replying is refused until the owner has taken the chat over", async () => {
  const res = await tenant(a, (tx) =>
    sendOwnerReply(tx, {
      clientId: a,
      conversationId: chat.ali!,
      text: "hi",
      withinWindow: () => true,
    }),
  );
  assert.deepEqual(res, { ok: false, reason: "not_taken_over" });
});

test("taking over a chat hands it to the owner and records who", async () => {
  const res = await tenant(a, (tx) => takeOverChat(tx, chat.ali!, "owner@example.com"));
  assert.deepEqual(res, { ok: true, alreadyWithOwner: false });

  const c = (await tenant(a, (tx) => getChat(tx, chat.ali!)))!;
  assert.equal(c.state, "handed_off");
  assert.equal(c.openHandoff?.note, "Taken over by owner@example.com");

  // Pressing it again changes nothing and creates no second handoff.
  assert.deepEqual(await tenant(a, (tx) => takeOverChat(tx, chat.ali!, "owner@example.com")), {
    ok: true,
    alreadyWithOwner: true,
  });
  const open = await db.select().from(handoffs).where(eq(handoffs.conversationId, chat.ali!));
  assert.equal(open.length, 1);
});

test("an owner's reply is checked, then queued as sent by the owner", async () => {
  const send = (text: string, withinWindow = () => true) =>
    tenant(a, (tx) =>
      sendOwnerReply(tx, { clientId: a, conversationId: chat.ali!, text, withinWindow }),
    );

  assert.deepEqual(await send("   "), { ok: false, reason: "empty" });
  assert.deepEqual(await send("x".repeat(MAX_OWNER_REPLY_CHARS + 1)), {
    ok: false,
    reason: "too_long",
  });
  assert.deepEqual(await send("hello", () => false), { ok: false, reason: "window_closed" });

  const sent = await send("  Aap ka order 20 minute mein ready hoga.  ");
  assert.ok(sent.ok);

  const c = (await tenant(a, (tx) => getChat(tx, chat.ali!)))!;
  const last = c.messages.at(-1)!;
  assert.equal(last.direction, "outbound");
  assert.equal(last.sentBy, "owner");
  assert.equal(last.status, "queued");
  assert.equal(last.body, "Aap ka order 20 minute mein ready hoga."); // trimmed
  assert.equal(c.messages.filter((m) => m.sentBy === "owner").length, 1); // the refusals queued nothing
});

test("the window rule is given the customer's last message time", async () => {
  const wrote = ago(60 * 25); // 25 hours ago: outside WhatsApp's 24-hour window
  await conversation("window", a, phoneA, "Window", { lastInboundAt: wrote });
  await tenant(a, (tx) => takeOverChat(tx, chat.window!, "owner@example.com"));

  let received: Date | null | undefined;
  const res = await tenant(a, (tx) =>
    sendOwnerReply(tx, {
      clientId: a,
      conversationId: chat.window!,
      text: "hello",
      withinWindow: (lastInboundAt) => {
        received = lastInboundAt;
        return now.getTime() - (lastInboundAt?.getTime() ?? 0) < 24 * 60 * 60_000;
      },
    }),
  );
  assert.deepEqual(received, wrote);
  assert.deepEqual(res, { ok: false, reason: "window_closed" });
});

test("returning the chat to the assistant ends the handoff, and replying stops again", async () => {
  assert.equal(await tenant(a, (tx) => resumeConversation(tx, chat.ali!)), true);
  const c = (await tenant(a, (tx) => getChat(tx, chat.ali!)))!;
  assert.equal(c.state, "browsing");
  assert.equal(c.openHandoff, null);

  const res = await tenant(a, (tx) =>
    sendOwnerReply(tx, {
      clientId: a,
      conversationId: chat.ali!,
      text: "hi",
      withinWindow: () => true,
    }),
  );
  assert.deepEqual(res, { ok: false, reason: "not_taken_over" });
});

test("one business can neither list, take over nor reply in another's chats", async () => {
  const theirsList = await tenant(a, (tx) => listChats(tx, { filter: "all" }));
  assert.ok(!theirsList.chats.some((c) => c.customerName === "Rival Customer"));
  assert.ok(!theirsList.chats.some((c) => c.lastMessage === "secret message"));

  assert.deepEqual(await tenant(a, (tx) => takeOverChat(tx, chat.theirs!, "x@example.com")), {
    ok: false,
    reason: "not_found",
  });
  assert.deepEqual(
    await tenant(a, (tx) =>
      sendOwnerReply(tx, {
        clientId: a,
        conversationId: chat.theirs!,
        text: "hi",
        withinWindow: () => true,
      }),
    ),
    { ok: false, reason: "not_found" },
  );

  const own = await tenant(b, (tx) => listChats(tx, { filter: "all" }));
  assert.deepEqual(
    own.chats.map((c) => c.customerName),
    ["Rival Customer"],
  );
  assert.deepEqual(await tenant(b, (tx) => countChats(tx)), { all: 1, waiting: 1, with_owner: 0 });
});
