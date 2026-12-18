import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, knowledgeItems } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { listKnowledge } from "./knowledge.ts";
import { searchMenu } from "./order-draft.ts";
import {
  createItem,
  getHours,
  getItem,
  HOURS_NAME,
  saveHours,
  setItemAvailable,
  updateItem,
  type ItemInput,
} from "./knowledge-admin.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let a: string;
let b: string;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "KnowA", slug: `know-adm-a-${run}`, businessType: "test" },
      { name: "KnowB", slug: `know-adm-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, a));
  await db.delete(clients).where(eq(clients.id, b));
  await sql.end();
});

const tenant = <T>(clientId: string, fn: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(db, clientId, fn);

const biryani: ItemInput = {
  kind: "menu_item",
  name: "Chicken Biryani",
  description: "Single plate",
  priceMinor: 45000,
  durationMinutes: null,
  bufferMinutes: 0,
  available: true,
  data: { aliases: ["biryani", "murghi biryani"] },
};

let biryaniId: string;

test("a new menu item is saved with its price, nickname list and availability", async () => {
  const res = await tenant(a, (tx) => createItem(tx, a, biryani));
  assert.ok(res.ok);
  if (!res.ok) return;
  biryaniId = res.id;

  const row = (await tenant(a, (tx) => getItem(tx, biryaniId)))!;
  assert.equal(row.kind, "menu_item");
  assert.equal(row.name, "Chicken Biryani");
  assert.equal(row.priceMinor, 45000);
  assert.equal(row.available, true);
  assert.deepEqual(row.data, { aliases: ["biryani", "murghi biryani"] });
  assert.equal(row.clientId, a);
});

test("two entries of the same kind cannot share a name, ignoring case", async () => {
  assert.deepEqual(
    await tenant(a, (tx) => createItem(tx, a, { ...biryani, name: "chicken BIRYANI" })),
    { ok: false, error: "duplicate_name" },
  );
});

test("the same name is fine for a different kind, or in another business", async () => {
  const faq = await tenant(a, (tx) =>
    createItem(tx, a, {
      ...biryani,
      kind: "faq",
      priceMinor: null,
      data: {},
      description: "Yes, halal.",
    }),
  );
  assert.ok(faq.ok);
  const other = await tenant(b, (tx) => createItem(tx, b, biryani));
  assert.ok(other.ok);
});

test("editing changes the entry and keeps other stored data such as a category", async () => {
  // The demo menu stores a category beside the nicknames.
  await db
    .update(knowledgeItems)
    .set({ data: { category: "rice", aliases: ["old nickname"] } })
    .where(eq(knowledgeItems.id, biryaniId));

  const res = await tenant(a, (tx) =>
    updateItem(tx, biryaniId, {
      ...biryani,
      name: "Chicken Biryani (Large)",
      priceMinor: 65000,
      description: "Large plate",
      data: { aliases: ["large biryani"] },
    }),
  );
  assert.deepEqual(res, { ok: true });

  const row = (await tenant(a, (tx) => getItem(tx, biryaniId)))!;
  assert.equal(row.name, "Chicken Biryani (Large)");
  assert.equal(row.priceMinor, 65000);
  assert.equal(row.description, "Large plate");
  assert.deepEqual(row.data, { category: "rice", aliases: ["large biryani"] });
});

test("clearing the nicknames removes them without touching the rest", async () => {
  await tenant(a, (tx) =>
    updateItem(tx, biryaniId, { ...biryani, name: "Chicken Biryani (Large)", data: {} }),
  );
  const row = (await tenant(a, (tx) => getItem(tx, biryaniId)))!;
  assert.deepEqual(row.data, { category: "rice" });
});

test("renaming onto another entry's name is refused, renaming to itself is fine", async () => {
  const other = await tenant(a, (tx) => createItem(tx, a, { ...biryani, name: "Beef Biryani" }));
  assert.ok(other.ok);
  assert.deepEqual(
    await tenant(a, (tx) => updateItem(tx, biryaniId, { ...biryani, name: "beef biryani" })),
    { ok: false, error: "duplicate_name" },
  );
  assert.deepEqual(
    await tenant(a, (tx) =>
      updateItem(tx, biryaniId, { ...biryani, name: "Chicken Biryani (Large)", priceMinor: 70000 }),
    ),
    { ok: true },
  );
});

test("an entry cannot change kind, and an unknown one is not found", async () => {
  assert.deepEqual(
    await tenant(a, (tx) =>
      updateItem(tx, biryaniId, { ...biryani, kind: "faq", name: "Chicken Biryani (Large)" }),
    ),
    { ok: false, error: "wrong_kind" },
  );
  assert.deepEqual(
    await tenant(a, (tx) => updateItem(tx, "00000000-0000-4000-8000-000000000000", biryani)),
    { ok: false, error: "not_found" },
  );
});

test("hiding an item removes it from what customers see, and showing it brings it back", async () => {
  const visible = (query: string) =>
    tenant(a, async (tx) => (await searchMenu(tx, query)).map((m) => m.name));
  assert.ok((await visible("large")).includes("Chicken Biryani (Large)"));

  assert.deepEqual(await tenant(a, (tx) => setItemAvailable(tx, biryaniId, false)), { ok: true });
  assert.ok(!(await visible("large")).includes("Chicken Biryani (Large)")); // not offered
  const all = await tenant(a, (tx) =>
    listKnowledge(tx, { kind: "menu_item", includeUnavailable: true }),
  );
  assert.ok(all.some((i) => i.id === biryaniId && !i.available)); // still in the owner's list

  await tenant(a, (tx) => setItemAvailable(tx, biryaniId, true));
  assert.ok((await visible("large")).includes("Chicken Biryani (Large)"));
});

test("a changed price is what the assistant uses next", async () => {
  await tenant(a, (tx) =>
    updateItem(tx, biryaniId, { ...biryani, name: "Chicken Biryani (Large)", priceMinor: 99900 }),
  );
  const hit = (await tenant(a, (tx) => searchMenu(tx, "large")))[0]!;
  assert.equal(hit.priceMinor, 99900);
});

test("opening hours are created once and then updated in place", async () => {
  assert.equal(await tenant(a, (tx) => getHours(tx)), null);
  const week = { mon: ["12:00", "23:30"], tue: null };

  await tenant(a, (tx) =>
    saveHours(tx, a, { week, description: "Mon 12:00–23:30; Tue–Sun closed" }),
  );
  const first = (await tenant(a, (tx) => getHours(tx)))!;
  assert.equal(first.kind, "hours");
  assert.equal(first.name, HOURS_NAME);
  assert.equal(first.description, "Mon 12:00–23:30; Tue–Sun closed");
  assert.deepEqual(first.data, { week });

  const week2 = { mon: ["10:00", "20:00"] };
  await tenant(a, (tx) => saveHours(tx, a, { week: week2, description: "Mon 10:00–20:00" }));
  const second = (await tenant(a, (tx) => getHours(tx)))!;
  assert.equal(second.id, first.id); // the same entry, not a second one
  assert.deepEqual(second.data, { week: week2 });
  const count = (
    await tenant(a, (tx) => listKnowledge(tx, { kind: "hours", includeUnavailable: true }))
  ).length;
  assert.equal(count, 1);
});

test("one business cannot read, change or hide another's entries", async () => {
  const theirs = (await tenant(
    b,
    async (tx) => (await listKnowledge(tx, { kind: "menu_item" }))[0],
  ))!;

  assert.equal(await tenant(a, (tx) => getItem(tx, theirs.id)), null);
  assert.deepEqual(await tenant(a, (tx) => updateItem(tx, theirs.id, biryani)), {
    ok: false,
    error: "not_found",
  });
  assert.deepEqual(await tenant(a, (tx) => setItemAvailable(tx, theirs.id, false)), { ok: false });
  assert.equal(
    (await db.select().from(knowledgeItems).where(eq(knowledgeItems.id, theirs.id)))[0]!.available,
    true,
  );

  assert.equal(await tenant(b, (tx) => getHours(tx)), null); // hours saved above are A's
});
