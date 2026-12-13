import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, conversations, customers, knowledgeItems, phoneNumbers } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { importKnowledge } from "./knowledge.ts";
import { DEMO_KNOWLEDGE } from "./demo-business.ts";
import { InvalidTransitionError } from "./conversation-state.ts";
import {
  getOrderSummary,
  OrderDraftError,
  searchMenu,
  updateOrderDraft,
  type DraftChange,
} from "./order-draft.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let otherClientId: string;
let conversationId: string;
const ids: Record<string, string> = {};

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "Draft", slug: `draft-${run}`, businessType: "test" },
      { name: "Other", slug: `draft-other-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  clientId = rows[0]!.id;
  otherClientId = rows[1]!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-draft-${run}`, displayNumber: "+920000000009" })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: "923001113333" })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cu!.id, phoneNumberId: p!.id })
    .returning({ id: conversations.id });
  conversationId = cv!.id;

  await withTenant(db, clientId, (tx) => importKnowledge(tx, clientId, DEMO_KNOWLEDGE));
  await withTenant(db, otherClientId, (tx) =>
    importKnowledge(tx, otherClientId, [{ kind: "menu_item", name: "Pizza", priceMinor: 100000 }]),
  );
  for (const row of await db
    .select()
    .from(knowledgeItems)
    .where(eq(knowledgeItems.clientId, clientId))) {
    ids[row.name] = row.id;
  }
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await db.delete(clients).where(eq(clients.id, otherClientId));
  await sql.end();
});

const update = (changes: DraftChange[]) =>
  withTenant(db, clientId, (tx) => updateOrderDraft(tx, conversationId, changes));
const summary = () => withTenant(db, clientId, (tx) => getOrderSummary(tx, conversationId));
const setState = (state: "browsing" | "confirmed" | "handed_off" | "awaiting_confirmation") =>
  db.update(conversations).set({ state }).where(eq(conversations.id, conversationId));
const reset = () =>
  db
    .update(conversations)
    .set({ state: "browsing", orderDraft: {} })
    .where(eq(conversations.id, conversationId));

// ---------------------------------------------------------------- search

test("search finds items by name, alias and Roman Urdu words", async () => {
  const find = (q: string) => withTenant(db, clientId, (tx) => searchMenu(tx, q));
  assert.equal((await find("biryani"))[0]!.name, "Chicken Biryani");
  assert.equal((await find("karahi")).length, 2);
  assert.equal((await find("cold drink"))[0]!.name, "Soft Drink (345ml)");
  assert.equal((await find("pani"))[0]!.name, "Mineral Water");
  assert.equal((await find("zzzz")).length, 0);
});

test("search only returns menu items, never policies or hours", async () => {
  const all = await withTenant(db, clientId, (tx) => searchMenu(tx, "", 100));
  assert.ok(all.length >= 10);
  assert.ok(all.every((m) => m.kind === "menu_item" || m.kind === "service"));
  const policy = await withTenant(db, clientId, (tx) => searchMenu(tx, "delivery"));
  assert.equal(policy.length, 0);
});

test("search never shows another client's menu", async () => {
  const hits = await withTenant(db, clientId, (tx) => searchMenu(tx, "pizza"));
  assert.equal(hits.length, 0);
});

// ---------------------------------------------------------------- draft

test("adding items uses database prices, totals correctly, and starts an order", async () => {
  await reset();
  const s = await update([
    { action: "add", itemId: ids["Chicken Biryani"]!, qty: 2 },
    { action: "add", itemId: ids["Naan"]!, qty: 3 },
  ]);
  assert.equal(s.state, "building_order");
  assert.equal(s.totalMinor, 2 * 45000 + 3 * 4000);
  assert.deepEqual(
    s.items.map((i) => [i.name, i.qty, i.lineTotalMinor]),
    [
      ["Chicken Biryani", 2, 90000],
      ["Naan", 3, 12000],
    ],
  );
  assert.deepEqual(await summary(), s);
});

test("adding the same item again increases its quantity", async () => {
  const s = await update([{ action: "add", itemId: ids["Naan"]!, qty: 1 }]);
  assert.equal(s.items.find((i) => i.name === "Naan")!.qty, 4);
});

test("set_qty and remove change the draft", async () => {
  let s = await update([{ action: "set_qty", itemId: ids["Naan"]!, qty: 2 }]);
  assert.equal(s.items.find((i) => i.name === "Naan")!.qty, 2);
  s = await update([{ action: "remove", itemId: ids["Naan"]! }]);
  assert.equal(s.items.length, 1);
  assert.equal(s.totalMinor, 90000);
});

test("removing the last item returns the chat to browsing", async () => {
  const s = await update([{ action: "remove", itemId: ids["Chicken Biryani"]! }]);
  assert.equal(s.state, "browsing");
  assert.equal(s.items.length, 0);
});

test("bad changes are rejected and leave the draft untouched", async () => {
  await reset();
  await update([{ action: "add", itemId: ids["Naan"]!, qty: 1 }]);
  const bad: DraftChange[][] = [
    [{ action: "add", itemId: ids["Raita"]!, qty: 0 }],
    [{ action: "add", itemId: ids["Raita"]!, qty: 1.5 }],
    [{ action: "add", itemId: ids["Raita"]!, qty: 51 }],
    [{ action: "add", itemId: ids["Delivery"]!, qty: 1 }], // a policy, not a menu item
    [{ action: "add", itemId: "00000000-0000-4000-8000-000000000000", qty: 1 }],
    [{ action: "remove", itemId: ids["Raita"]! }],
    [{ action: "set_qty", itemId: ids["Raita"]!, qty: 2 }],
    // The first change is fine, the second is not: neither must be applied.
    [
      { action: "add", itemId: ids["Raita"]!, qty: 1 },
      { action: "add", itemId: ids["Raita"]!, qty: 99 },
    ],
  ];
  for (const changes of bad) {
    await assert.rejects(update(changes), OrderDraftError);
  }
  const s = await summary();
  assert.deepEqual(
    s.items.map((i) => i.name),
    ["Naan"],
  );
});

test("another client's item cannot be ordered", async () => {
  const [pizza] = await db.select().from(knowledgeItems).where(eq(knowledgeItems.name, "Pizza"));
  await assert.rejects(update([{ action: "add", itemId: pizza!.id, qty: 1 }]), OrderDraftError);
});

test("an unavailable item cannot be ordered", async () => {
  await db
    .update(knowledgeItems)
    .set({ available: false })
    .where(eq(knowledgeItems.id, ids["Kheer"]!));
  await assert.rejects(update([{ action: "add", itemId: ids["Kheer"]!, qty: 1 }]), OrderDraftError);
  await db
    .update(knowledgeItems)
    .set({ available: true })
    .where(eq(knowledgeItems.id, ids["Kheer"]!));
});

test("changing an order that awaits confirmation reopens it", async () => {
  await reset();
  await update([{ action: "add", itemId: ids["Naan"]!, qty: 2 }]);
  await setState("awaiting_confirmation");
  const s = await update([{ action: "add", itemId: ids["Raita"]!, qty: 1 }]);
  assert.equal(s.state, "building_order");
  assert.equal(s.items.length, 2);
});

test("after a confirmed order, new items start a fresh order", async () => {
  await setState("confirmed");
  const s = await update([{ action: "add", itemId: ids["Kheer"]!, qty: 1 }]);
  assert.equal(s.state, "building_order");
  assert.deepEqual(
    s.items.map((i) => i.name),
    ["Kheer"],
  );
});

test("a handed-off chat cannot be changed by the bot", async () => {
  await setState("handed_off");
  await assert.rejects(
    update([{ action: "add", itemId: ids["Naan"]!, qty: 1 }]),
    InvalidTransitionError,
  );
  await reset();
});

test("an empty change list is rejected", async () => {
  await assert.rejects(update([]), OrderDraftError);
});
