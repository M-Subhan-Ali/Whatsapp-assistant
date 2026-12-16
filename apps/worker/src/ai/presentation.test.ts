import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import {
  clients,
  conversations,
  createDb,
  customers,
  DEMO_KNOWLEDGE,
  importKnowledge,
  phoneNumbers,
  withTenant,
} from "@app/db";
import { createOrderTools } from "./order-tools.ts";
import { buildOutgoing, createPresentation, pickLanguage } from "./presentation.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let conversationId: string;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Present", slug: `present-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-present-${run}`, displayNumber: "+920000000016" })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: "923001110001" })
    .returning({ id: customers.id });
  const [cv] = await db
    .insert(conversations)
    .values({ clientId, customerId: cu!.id, phoneNumberId: p!.id })
    .returning({ id: conversations.id });
  conversationId = cv!.id;
  await withTenant(db, clientId, (tx) => importKnowledge(tx, clientId, DEMO_KNOWLEDGE));
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

type Exec = (input: object, options: object) => Promise<Record<string, unknown>>;
const call = (t: unknown, input: object = {}) =>
  (t as { execute: Exec }).execute(input, { toolCallId: "t", messages: [] });
const tools = (presentation = createPresentation()) => ({
  presentation,
  tools: createOrderTools({ db, clientId, conversationId, currency: "PKR", presentation }),
});

test("a plain reply stays plain text", () => {
  assert.deepEqual(buildOutgoing("Salam!", null, { language: "english", currency: "PKR" }), {
    body: "Salam!",
  });
});

test("show_menu with several matches asks for a tappable list", async () => {
  const { presentation, tools: t } = tools();
  const res = await call(t.show_menu, { query: "karahi" });
  assert.equal(res.listShown, true);
  const p = presentation.get();
  assert.equal(p?.kind, "menu");

  const out = buildOutgoing("Karahi options:", p, { language: "roman_urdu", currency: "PKR" });
  assert.equal(out.interactive?.kind, "list");
  if (out.interactive?.kind === "list") {
    assert.equal(out.interactive.buttonText, "Menu dekhein");
    assert.equal(out.interactive.rows.length, 2);
    assert.match(out.interactive.rows[0]!.description!, /^Rs /);
  }
  assert.match(out.body, /^Karahi options:\n\n1\. Chicken Karahi/);
});

test("show_menu with one match shows no list", async () => {
  const { presentation, tools: t } = tools();
  const res = await call(t.show_menu, { query: "kheer" });
  assert.equal(res.listShown, false);
  assert.equal(presentation.get(), null);
});

test("the whole menu fits in one list of at most 10 rows", async () => {
  const { presentation, tools: t } = tools();
  await call(t.show_menu, { query: "" });
  const out = buildOutgoing("Our menu:", presentation.get(), {
    language: "english",
    currency: "PKR",
  });
  assert.ok(out.interactive?.kind === "list" && out.interactive.rows.length === 10);
});

test("asking for confirmation attaches Confirm / Change / Cancel buttons", async () => {
  const { presentation, tools: t } = tools();
  const items = (await call(t.search_menu, { query: "naan" })) as unknown as {
    results: { itemId: string }[];
  };
  await call(t.update_order_draft, {
    changes: [{ action: "add", itemId: items.results[0]!.itemId, qty: 2 }],
  });
  assert.equal(presentation.get(), null); // nothing yet: still building the order

  await call(t.request_confirmation);
  assert.equal(presentation.get()?.kind, "confirm");

  const out = buildOutgoing("2 x Naan = Rs 80. Confirm?", presentation.get(), {
    language: "english",
    currency: "PKR",
  });
  assert.equal(out.interactive?.kind, "buttons");
  assert.match(out.body, /1\. Yes, confirm\n2\. Change order\n3\. Cancel/);
});

test("a refused confirmation request attaches no buttons", async () => {
  // The order is now awaiting confirmation; requesting again from that state is invalid.
  const { presentation, tools: t } = tools();
  const res = await call(t.request_confirmation);
  assert.equal(res.ok, false);
  assert.equal(presentation.get(), null);
});

test("button language follows the customer, then the business default", () => {
  assert.equal(pickLanguage("biryani kitne ki hai", "en"), "roman_urdu");
  assert.equal(pickLanguage("What is the price?", "ur"), "english");
  assert.equal(pickLanguage("بریانی کتنے کی ہے", "en"), "urdu");
  assert.equal(pickLanguage("👍", "en"), "english");
  assert.equal(pickLanguage("👍", "ur"), "roman_urdu");
});
