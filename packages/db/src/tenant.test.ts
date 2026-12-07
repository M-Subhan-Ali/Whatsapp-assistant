import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, customers, knowledgeItems } from "./schema.ts";
import { withTenant } from "./tenant.ts";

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
      { name: "A", slug: `iso-a-${run}`, businessType: "test" },
      { name: "B", slug: `iso-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  await db.insert(knowledgeItems).values([
    { clientId: a, kind: "faq", name: "a-item" },
    { clientId: b, kind: "faq", name: "b-item" },
  ]);
  await db.insert(customers).values([
    { clientId: a, waId: "923000000001" },
    { clientId: b, waId: "923000000002" },
  ]);
});

after(async () => {
  await db.delete(clients).where(inArray(clients.id, [a, b])); // cascades
  await sql.end();
});

test("tenant reads only its own rows", async () => {
  const rows = await withTenant(db, a, (tx) => tx.select().from(knowledgeItems));
  assert.deepEqual(
    rows.map((r) => r.name),
    ["a-item"],
  );
  const cust = await withTenant(db, b, (tx) => tx.select().from(customers));
  assert.deepEqual(
    cust.map((r) => r.waId),
    ["923000000002"],
  );
});

test("tenant cannot read another tenant's row by id", async () => {
  const other = await db.select().from(knowledgeItems).where(eq(knowledgeItems.clientId, b));
  const rows = await withTenant(db, a, (tx) =>
    tx.select().from(knowledgeItems).where(eq(knowledgeItems.id, other[0]!.id)),
  );
  assert.equal(rows.length, 0);
});

test("tenant sees only its own client row", async () => {
  const rows = await withTenant(db, a, (tx) => tx.select().from(clients));
  assert.deepEqual(
    rows.map((r) => r.id),
    [a],
  );
});

test("tenant cannot insert a row for another tenant", async () => {
  await assert.rejects(
    withTenant(db, a, (tx) =>
      tx.insert(knowledgeItems).values({ clientId: b, kind: "faq", name: "evil" }),
    ),
  );
});

test("tenant cannot update or delete another tenant's rows", async () => {
  const updated = await withTenant(db, a, (tx) =>
    tx
      .update(knowledgeItems)
      .set({ name: "hacked" })
      .where(eq(knowledgeItems.clientId, b))
      .returning(),
  );
  assert.equal(updated.length, 0);
  const deleted = await withTenant(db, a, (tx) =>
    tx.delete(knowledgeItems).where(eq(knowledgeItems.clientId, b)).returning(),
  );
  assert.equal(deleted.length, 0);
  const still = await db.select().from(knowledgeItems).where(eq(knowledgeItems.clientId, b));
  assert.equal(still[0]?.name, "b-item");
});

test("tenant cannot move a row to another tenant", async () => {
  await assert.rejects(
    withTenant(db, a, (tx) =>
      tx.update(knowledgeItems).set({ clientId: b }).where(eq(knowledgeItems.clientId, a)),
    ),
  );
});

test("no tenant context sees nothing", async () => {
  const rows = await db.transaction(async (tx) => {
    await tx.execute(`set local role app_tenant`);
    return tx.select().from(knowledgeItems);
  });
  assert.equal(rows.length, 0);
});

test("withTenant rejects a non-UUID client id", () => {
  assert.throws(() => withTenant(db, "' or 1=1 --", async () => 1), /UUID/);
});
