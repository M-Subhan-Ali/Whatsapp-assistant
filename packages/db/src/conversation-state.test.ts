import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, conversations, customers, phoneNumbers } from "./schema.ts";
import {
  InvalidTransitionError,
  nextState,
  transitionConversation,
  type ConversationEvent,
  type ConversationState,
} from "./conversation-state.ts";
import { withTenant } from "./tenant.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let conversationId: string;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "State", slug: `state-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-state-${run}`, displayNumber: "+920000000008" })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: "923001112222" })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cu!.id, phoneNumberId: p!.id })
    .returning({ id: conversations.id });
  conversationId = cv!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

const full = { hasItems: true };

test("happy path: browse, build, confirm", () => {
  assert.equal(nextState("browsing", "add_item", full), "building_order");
  assert.equal(nextState("building_order", "add_item", full), "building_order");
  assert.equal(nextState("building_order", "request_confirmation", full), "awaiting_confirmation");
  assert.equal(nextState("awaiting_confirmation", "confirm", full), "confirmed");
});

test("customer can change or cancel before confirming", () => {
  assert.equal(nextState("awaiting_confirmation", "edit_order", full), "building_order");
  assert.equal(nextState("awaiting_confirmation", "clear_order", full), "browsing");
  assert.equal(nextState("building_order", "clear_order", full), "browsing");
});

test("a confirmed chat can start a new order", () => {
  assert.equal(nextState("confirmed", "add_item", full), "building_order");
});

test("cannot confirm without being asked to confirm first", () => {
  for (const from of ["browsing", "building_order", "confirmed"] as ConversationState[]) {
    assert.throws(() => nextState(from, "confirm", full), InvalidTransitionError);
  }
});

test("empty orders cannot be summarised or confirmed", () => {
  assert.throws(
    () => nextState("building_order", "request_confirmation", { hasItems: false }),
    /empty/,
  );
  assert.throws(() => nextState("awaiting_confirmation", "confirm", { hasItems: false }), /empty/);
});

test("handoff works from every state and only the owner can resume", () => {
  for (const from of [
    "browsing",
    "building_order",
    "awaiting_confirmation",
    "confirmed",
  ] as ConversationState[]) {
    assert.equal(nextState(from, "handoff", full), "handed_off");
  }
  assert.equal(nextState("handed_off", "handoff", full), "handed_off");
  assert.equal(nextState("handed_off", "resume", full), "browsing");
  const blocked: ConversationEvent[] = [
    "add_item",
    "request_confirmation",
    "confirm",
    "edit_order",
    "clear_order",
  ];
  for (const event of blocked) {
    assert.throws(() => nextState("handed_off", event, full), /human/);
  }
});

test("resume is invalid unless handed off", () => {
  assert.throws(() => nextState("browsing", "resume", full), InvalidTransitionError);
});

test("stored conversation moves through the flow and persists", async () => {
  const run1 = (event: ConversationEvent) =>
    withTenant(db, clientId, (tx) => transitionConversation(tx, conversationId, event));

  assert.deepEqual(await run1("add_item"), { from: "browsing", to: "building_order" });

  // No items in the draft yet, so it cannot be summarised.
  await assert.rejects(run1("request_confirmation"), /empty/);

  await db
    .update(conversations)
    .set({ orderDraft: { items: [{ name: "Naan", qty: 2 }] } })
    .where(eq(conversations.id, conversationId));

  assert.deepEqual(await run1("request_confirmation"), {
    from: "building_order",
    to: "awaiting_confirmation",
  });
  assert.deepEqual(await run1("confirm"), { from: "awaiting_confirmation", to: "confirmed" });

  const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  assert.equal(row!.state, "confirmed");
});

test("a rejected transition leaves the stored state unchanged", async () => {
  await assert.rejects(
    withTenant(db, clientId, (tx) => transitionConversation(tx, conversationId, "confirm")),
    InvalidTransitionError,
  );
  const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  assert.equal(row!.state, "confirmed");
});

test("unknown conversation is an error", async () => {
  await assert.rejects(
    withTenant(db, clientId, (tx) =>
      transitionConversation(tx, "00000000-0000-4000-8000-000000000000", "add_item"),
    ),
    /not found/,
  );
});
