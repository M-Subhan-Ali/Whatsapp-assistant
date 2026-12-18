import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import {
  clients,
  conversations,
  customers,
  knowledgeItems,
  messages,
  orderItems,
  orders,
  ownerNotifications,
  phoneNumbers,
} from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { importKnowledge } from "./knowledge.ts";
import { DEMO_KNOWLEDGE } from "./demo-business.ts";
import { InvalidTransitionError } from "./conversation-state.ts";
import { OrderDraftError, updateOrderDraft } from "./order-draft.ts";
import { confirmOrder, requestConfirmation } from "./confirm-order.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let conversationId: string;
let n = 0;
const ids: Record<string, string> = {};

const isYes = (t: string) => /^(yes|haan)$/i.test(t.trim());
const confirm = () =>
  withTenant(db, clientId, (tx) => confirmOrder(tx, conversationId, { isYes, currency: "PKR" }));
const request = async () => {
  await pause();
  return withTenant(db, clientId, (tx) => requestConfirmation(tx, conversationId));
};
const add = (name: string, qty: number) =>
  withTenant(db, clientId, (tx) =>
    updateOrderDraft(tx, conversationId, [{ action: "add", itemId: ids[name]!, qty }]),
  );
/** Real time moves a little between steps, so message times are strictly increasing. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
const customerSays = async (body: string) => {
  await pause();
  n += 1;
  await db.insert(messages).values({
    clientId,
    conversationId,
    direction: "inbound",
    body,
    waMessageId: `wamid.confirm.${run}.${n}`,
    createdAt: new Date(),
  });
};
/** A voice note: no typed body, only what it was transcribed as. */
const customerSendsVoiceNote = async (transcript: string) => {
  await pause();
  n += 1;
  await db.insert(messages).values({
    clientId,
    conversationId,
    direction: "inbound",
    type: "audio",
    transcript,
    waMessageId: `wamid.confirm.${run}.${n}`,
    createdAt: new Date(),
  });
};
/** The bot's reply that shows the customer the order summary. */
const botShowsSummary = async () => {
  await pause();
  n += 1;
  await db.insert(messages).values({
    clientId,
    conversationId,
    direction: "outbound",
    body: "2 x Chicken Biryani = Rs 900. Confirm?",
    createdAt: new Date(),
  });
};
const reset = () =>
  db
    .update(conversations)
    .set({ state: "browsing", orderDraft: {} })
    .where(eq(conversations.id, conversationId));
const orderCount = async () =>
  (await db.select().from(orders).where(eq(orders.conversationId, conversationId))).length;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Confirm", slug: `confirm-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-confirm-${run}`, displayNumber: "+920000000011" })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: "923001115555" })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cu!.id, phoneNumberId: p!.id })
    .returning({ id: conversations.id });
  conversationId = cv!.id;
  await withTenant(db, clientId, (tx) => importKnowledge(tx, clientId, DEMO_KNOWLEDGE));
  for (const row of await db
    .select()
    .from(knowledgeItems)
    .where(eq(knowledgeItems.clientId, clientId))) {
    ids[row.name] = row.id;
  }
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

test("an empty order cannot be put up for confirmation", async () => {
  await assert.rejects(request(), InvalidTransitionError);
});

test("cannot confirm an order that was never summarised", async () => {
  await add("Chicken Biryani", 2);
  await customerSays("yes");
  await assert.rejects(confirm(), InvalidTransitionError);
  assert.equal(await orderCount(), 0);
});

test("requesting confirmation moves the chat to awaiting_confirmation", async () => {
  const s = await request();
  assert.equal(s.state, "awaiting_confirmation");
  assert.equal(s.totalMinor, 90000);
});

test("anything other than an explicit yes does not confirm", async () => {
  await botShowsSummary();
  await customerSays("what is the total?");
  await assert.rejects(confirm(), OrderDraftError);
  assert.equal(await orderCount(), 0);
  const [row] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  assert.equal(row!.state, "awaiting_confirmation");
});

test("an explicit yes creates the order with a price snapshot", async () => {
  await customerSays("yes");
  const res = await confirm();
  assert.equal(res.status, "confirmed");
  if (res.status !== "confirmed") return;
  assert.equal(res.alreadyConfirmed, false);
  assert.equal(res.summary.totalMinor, 90000);

  const [order] = await db.select().from(orders).where(eq(orders.id, res.orderId));
  assert.equal(order!.totalMinor, 90000);
  assert.equal(order!.status, "new");
  assert.equal(order!.currency, "PKR");
  const lines = await db.select().from(orderItems).where(eq(orderItems.orderId, res.orderId));
  assert.deepEqual(
    lines.map((l) => [l.name, l.quantity, l.unitPriceMinor]),
    [["Chicken Biryani", 2, 45000]],
  );
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  assert.equal(conv!.state, "confirmed");

  // The owner is to be told: one pending alert for this order.
  const alerts = await db
    .select()
    .from(ownerNotifications)
    .where(eq(ownerNotifications.refId, res.orderId));
  assert.deepEqual(
    alerts.map((a) => [a.kind, a.status, a.clientId]),
    [["new_order", "pending", clientId]],
  );
});

test("confirming twice does not create a second order or a second alert", async () => {
  const again = await confirm();
  assert.equal(again.status, "confirmed");
  if (again.status === "confirmed") assert.equal(again.alreadyConfirmed, true);
  assert.equal(await orderCount(), 1);
  const alerts = await db
    .select()
    .from(ownerNotifications)
    .where(eq(ownerNotifications.clientId, clientId));
  assert.equal(alerts.length, 1);
});

test("if the price changed after the summary, the customer must confirm again", async () => {
  await reset();
  await add("Naan", 2); // Rs 40 each
  await request();
  await botShowsSummary();
  await db
    .update(knowledgeItems)
    .set({ priceMinor: 5000 })
    .where(eq(knowledgeItems.id, ids["Naan"]!));
  await customerSays("haan");

  const res = await confirm();
  assert.equal(res.status, "menu_changed");
  assert.equal(res.summary.state, "building_order");
  assert.equal(res.summary.totalMinor, 10000);
  assert.equal(await orderCount(), 1); // still only the first order

  await request();
  await botShowsSummary();
  await customerSays("yes");
  const final = await confirm();
  assert.equal(final.status, "confirmed");
  assert.equal(await orderCount(), 2);
  await db
    .update(knowledgeItems)
    .set({ priceMinor: 4000 })
    .where(eq(knowledgeItems.id, ids["Naan"]!));
});

test("an item that became unavailable is dropped and needs a fresh confirmation", async () => {
  await reset();
  await add("Kheer", 1);
  await add("Raita", 1);
  await request();
  await botShowsSummary();
  await db
    .update(knowledgeItems)
    .set({ available: false })
    .where(eq(knowledgeItems.id, ids["Kheer"]!));
  await customerSays("yes");
  const res = await confirm();
  assert.equal(res.status, "menu_changed");
  assert.deepEqual(
    res.summary.items.map((i) => i.name),
    ["Raita"],
  );
  await db
    .update(knowledgeItems)
    .set({ available: true })
    .where(eq(knowledgeItems.id, ids["Kheer"]!));
});

test("a handed-off chat cannot be confirmed", async () => {
  await db
    .update(conversations)
    .set({ state: "handed_off" })
    .where(eq(conversations.id, conversationId));
  await customerSays("yes");
  await assert.rejects(confirm(), InvalidTransitionError);
});

test("a yes typed before the summary was shown cannot be reused to place the order", async () => {
  await reset();
  await add("Chicken Biryani", 2);
  await customerSays("yes"); // said earlier, about something else
  await request();

  // The summary has not gone out yet: the order must not be placed.
  await assert.rejects(confirm(), /has not seen the summary yet/);
  // It went out, but the customer has not answered it.
  await botShowsSummary();
  await assert.rejects(confirm(), /has not answered since the summary/);
  assert.equal(await orderCount(), 2);

  await customerSays("yes"); // the real answer
  assert.equal((await confirm()).status, "confirmed");
  assert.equal(await orderCount(), 3);
});

test("a spoken yes in a voice note never places the order, a typed one does", async () => {
  await reset();
  await add("Naan", 2);
  await request();
  await botShowsSummary();

  await customerSendsVoiceNote("haan");
  await assert.rejects(confirm(), /voice note; a spoken yes is not enough/);
  const [still] = await db.select().from(conversations).where(eq(conversations.id, conversationId));
  assert.equal(still!.state, "awaiting_confirmation");

  await customerSays("yes");
  assert.equal((await confirm()).status, "confirmed");
});

test("changing the order after the summary needs a new summary and a new answer", async () => {
  await reset();
  await add("Naan", 2);
  await request();
  await botShowsSummary();
  await add("Raita", 1); // the customer changed their mind: back to building the order
  await request(); // a new summary is prepared
  await customerSays("yes"); // answers the OLD summary, not the new one

  await assert.rejects(confirm(), /has not seen the summary yet/);
});

test("a confirmation state with no recorded summary time is refused", async () => {
  await reset();
  await add("Naan", 1);
  await db
    .update(conversations)
    .set({ state: "awaiting_confirmation" })
    .where(eq(conversations.id, conversationId));
  await customerSays("yes");
  await assert.rejects(confirm(), /never requested/);
});
