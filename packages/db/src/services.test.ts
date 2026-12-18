import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, knowledgeItems } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { importKnowledge } from "./knowledge.ts";
import {
  createItem,
  getItem,
  setItemAvailable,
  updateItem,
  type ItemInput,
} from "./knowledge-admin.ts";
import { listBookableServices } from "./services.ts";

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
      { name: "SvcA", slug: `svc-a-${run}`, businessType: "test" },
      { name: "SvcB", slug: `svc-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
});

after(async () => {
  for (const id of [a, b]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

const tenant = <T>(clientId: string, fn: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(db, clientId, fn);

const haircut: ItemInput = {
  kind: "service",
  name: "Haircut",
  description: "Wash and cut",
  priceMinor: 80000,
  durationMinutes: 30,
  bufferMinutes: 10,
  available: true,
  data: { aliases: ["trim"] },
};

test("a service keeps its length and the gap after it", async () => {
  const res = await tenant(a, (tx) => createItem(tx, a, haircut));
  assert.ok(res.ok);
  if (!res.ok) return;
  const row = (await tenant(a, (tx) => getItem(tx, res.id)))!;
  assert.equal(row.durationMinutes, 30);
  assert.equal(row.bufferMinutes, 10);

  await tenant(a, (tx) => updateItem(tx, res.id, { ...haircut, bufferMinutes: 20 }));
  assert.equal((await tenant(a, (tx) => getItem(tx, res.id)))!.bufferMinutes, 20);
});

test("an entry with no gap set has none, including ones imported without it", async () => {
  await tenant(a, (tx) =>
    importKnowledge(tx, a, [
      { kind: "service", name: "Beard trim", priceMinor: 30000, durationMinutes: 15 },
      { kind: "service", name: "Massage", durationMinutes: 60, bufferMinutes: 15 },
    ]),
  );
  const services = await tenant(a, (tx) => listBookableServices(tx));
  assert.equal(services.find((s) => s.name === "Beard trim")!.bufferMinutes, 0);
  assert.equal(services.find((s) => s.name === "Massage")!.bufferMinutes, 15);
});

test("the database refuses a gap that is negative or over four hours", async () => {
  for (const bad of [-1, 241]) {
    await assert.rejects(
      tenant(a, (tx) =>
        tx.insert(knowledgeItems).values({
          clientId: a,
          kind: "service",
          name: `Bad ${bad}`,
          durationMinutes: 30,
          bufferMinutes: bad,
        }),
      ),
      (err: unknown) => {
        // Drizzle wraps the Postgres error; 23514 is "check constraint violated".
        const cause = (err as { cause?: { code?: string; constraint_name?: string } }).cause;
        assert.equal(cause?.code, "23514");
        assert.equal(cause?.constraint_name, "knowledge_items_buffer_chk");
        return true;
      },
    );
  }
});

test("only switched-on services with a length can be booked, sorted by name", async () => {
  await tenant(a, (tx) =>
    importKnowledge(tx, a, [
      { kind: "service", name: "On enquiry" }, // no length: cannot be booked
      { kind: "menu_item", name: "Tea", priceMinor: 5000 }, // not a service
    ]),
  );
  const names = (await tenant(a, (tx) => listBookableServices(tx))).map((s) => s.name);
  assert.deepEqual(names, ["Beard trim", "Haircut", "Massage"]);

  const [massage] = await db
    .select()
    .from(knowledgeItems)
    .where(eq(knowledgeItems.name, "Massage"));
  await tenant(a, (tx) => setItemAvailable(tx, massage!.id, false));
  assert.deepEqual(
    (await tenant(a, (tx) => listBookableServices(tx))).map((s) => s.name),
    ["Beard trim", "Haircut"],
  );
});

test("a service lists its price, nicknames and length for the assistant", async () => {
  const cut = (await tenant(a, (tx) => listBookableServices(tx))).find(
    (s) => s.name === "Haircut",
  )!;
  assert.equal(cut.priceMinor, 80000);
  assert.equal(cut.durationMinutes, 30);
  assert.deepEqual(cut.aliases, ["trim"]);
});

test("one business never sees another's services", async () => {
  assert.deepEqual(await tenant(b, (tx) => listBookableServices(tx)), []);
});
