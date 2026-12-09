import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { importKnowledge, listKnowledge } from "./knowledge.ts";
import { DEMO_KNOWLEDGE } from "./demo-business.ts";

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
      { name: "KA", slug: `know-a-${run}`, businessType: "test" },
      { name: "KB", slug: `know-b-${run}`, businessType: "test" },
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

test("imports the demo business and lists it by kind", async () => {
  const res = await withTenant(db, a, (tx) => importKnowledge(tx, a, DEMO_KNOWLEDGE));
  assert.equal(res.inserted, DEMO_KNOWLEDGE.length);
  const menu = await withTenant(db, a, (tx) => listKnowledge(tx, { kind: "menu_item" }));
  assert.ok(menu.length >= 10);
  assert.ok(menu.every((m) => Number.isInteger(m.priceMinor)));
  const hours = await withTenant(db, a, (tx) => listKnowledge(tx, { kind: "hours" }));
  assert.equal(hours.length, 1);
});

test("re-import updates in place and does not duplicate", async () => {
  const res = await withTenant(db, a, (tx) =>
    importKnowledge(tx, a, [{ kind: "menu_item", name: "chicken biryani", priceMinor: 50000 }]),
  );
  assert.deepEqual(res, { inserted: 0, updated: 1, disabled: 0 });
  const menu = await withTenant(db, a, (tx) => listKnowledge(tx, { kind: "menu_item" }));
  const biryani = menu.filter((m) => m.name.toLowerCase() === "chicken biryani");
  assert.equal(biryani.length, 1);
  assert.equal(biryani[0]!.priceMinor, 50000);
});

test("prune disables missing items instead of deleting them", async () => {
  const keep = DEMO_KNOWLEDGE.filter((i) => i.name !== "Kheer");
  const res = await withTenant(db, a, (tx) => importKnowledge(tx, a, keep, { prune: true }));
  assert.equal(res.disabled, 1);
  const available = await withTenant(db, a, (tx) => listKnowledge(tx, { kind: "menu_item" }));
  assert.ok(!available.some((m) => m.name === "Kheer"));
  const all = await withTenant(db, a, (tx) =>
    listKnowledge(tx, { kind: "menu_item", includeUnavailable: true }),
  );
  assert.ok(all.some((m) => m.name === "Kheer" && !m.available));
});

test("another client cannot see these items", async () => {
  const seen = await withTenant(db, b, (tx) => listKnowledge(tx, { includeUnavailable: true }));
  assert.equal(seen.length, 0);
});

test("rejects bad input", async () => {
  await assert.rejects(
    withTenant(db, b, (tx) =>
      importKnowledge(tx, b, [{ kind: "menu_item", name: "X", priceMinor: 9.5 }]),
    ),
    /integer/,
  );
  await assert.rejects(
    withTenant(db, b, (tx) =>
      importKnowledge(tx, b, [
        { kind: "faq", name: "Dup" },
        { kind: "faq", name: "dup" },
      ]),
    ),
    /duplicate/,
  );
});
