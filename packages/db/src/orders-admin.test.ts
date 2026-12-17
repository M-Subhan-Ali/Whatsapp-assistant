import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, customers, orderItems, orders } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import {
  allowedNext,
  changeOrderStatus,
  countOrders,
  listOrders,
  ORDER_NEXT,
  type OrderStatus,
} from "./orders-admin.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const base = new Date("2026-12-09T10:00:00Z").getTime();
const at = (minutes: number) => new Date(base + minutes * 60_000);

let a: string;
let b: string;
let customerA: string;
let customerB: string;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "OrdersA", slug: `orders-a-${run}`, businessType: "test" },
      { name: "OrdersB", slug: `orders-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  const people = await db
    .insert(customers)
    .values([
      { clientId: a, waId: "923001000001", name: "Ali" },
      { clientId: b, waId: "923001000002", name: "Other" },
    ])
    .returning({ id: customers.id });
  customerA = people[0]!.id;
  customerB = people[1]!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, a));
  await db.delete(clients).where(eq(clients.id, b));
  await sql.end();
});

async function order(
  clientId: string,
  customerId: string,
  status: OrderStatus,
  minute: number,
  items: [string, number][] = [],
) {
  const [row] = await db
    .insert(orders)
    .values({ clientId, customerId, status, totalMinor: 1000, createdAt: at(minute) })
    .returning({ id: orders.id });
  if (items.length) {
    await db.insert(orderItems).values(
      items.map(([name, quantity]) => ({
        clientId,
        orderId: row!.id,
        name,
        quantity,
        unitPriceMinor: 500,
      })),
    );
  }
  return row!.id;
}

const list = (filter: Parameters<typeof listOrders>[1]["filter"], rest = {}) =>
  withTenant(db, a, (tx) => listOrders(tx, { filter, ...rest }));
const change = (id: string, from: OrderStatus, to: OrderStatus, clientId = a) =>
  withTenant(db, clientId, (tx) => changeOrderStatus(tx, id, { from, to }));
const statusOf = async (id: string) =>
  (await db.select().from(orders).where(eq(orders.id, id)))[0]!;

test("the stage rules: forward one step, cancel until completed, then final", () => {
  assert.deepEqual(allowedNext("new"), ["preparing", "cancelled"]);
  assert.deepEqual(allowedNext("preparing"), ["ready", "cancelled"]);
  assert.deepEqual(allowedNext("ready"), ["completed", "cancelled"]);
  assert.deepEqual(allowedNext("completed"), []);
  assert.deepEqual(allowedNext("cancelled"), []);
  // No stage lets you jump ahead or go back.
  for (const [from, next] of Object.entries(ORDER_NEXT)) {
    assert.ok(!next.includes(from as OrderStatus));
    assert.ok(!next.includes("new"));
  }
});

test("active orders are shown oldest first, with their items", async () => {
  const o1 = await order(a, customerA, "new", 1, [["Chicken Biryani", 2]]);
  const o2 = await order(a, customerA, "ready", 2);
  const o3 = await order(a, customerA, "preparing", 3, [
    ["Naan", 4],
    ["Raita", 1],
  ]);
  await order(a, customerA, "completed", 4);
  await order(a, customerA, "cancelled", 5);

  const res = await list("active");
  assert.deepEqual(
    res.orders.map((o) => o.id),
    [o1, o2, o3],
  );
  assert.equal(res.next, null);
  assert.deepEqual(res.orders[0]!.items, [
    { name: "Chicken Biryani", quantity: 2, unitPriceMinor: 500 },
  ]);
  assert.equal(res.orders[2]!.items.length, 2);
  assert.equal(res.orders[0]!.customerName, "Ali");
  assert.equal(res.orders[0]!.customerWaId, "923001000001");
});

test("finished orders are shown newest first, and each tab shows only its own", async () => {
  const done = await list("completed");
  assert.equal(done.orders.length, 1);
  assert.equal(done.orders[0]!.status, "completed");
  const cancelled = await list("cancelled");
  assert.equal(cancelled.orders.length, 1);
  assert.equal(cancelled.orders[0]!.status, "cancelled");

  const all = await list("all");
  assert.equal(all.orders.length, 5);
  assert.deepEqual(
    all.orders.map((o) => o.createdAt),
    [at(5), at(4), at(3), at(2), at(1)],
  );
});

test("tab counts match what each tab shows", async () => {
  const counts = await withTenant(db, a, (tx) => countOrders(tx));
  assert.deepEqual(counts, { active: 3, completed: 1, cancelled: 1, all: 5 });
});

test("older orders load a page at a time, with nothing missed or repeated", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) ids.push(await order(a, customerA, "completed", 100 + i));
  // 8 completed orders now (1 earlier + 7), newest first.
  const first = await list("completed", { pageSize: 3 });
  assert.equal(first.orders.length, 3);
  assert.ok(first.next);
  const second = await list("completed", { pageSize: 3, before: first.next! });
  const third = await list("completed", { pageSize: 3, before: second.next! });
  assert.equal(third.orders.length, 2);
  assert.equal(third.next, null);

  const seen = [...first.orders, ...second.orders, ...third.orders].map((o) => o.id);
  assert.equal(new Set(seen).size, 8); // no duplicates
  assert.deepEqual(seen.slice(0, 7), [...ids].reverse()); // newest first
});

test("orders created in the same instant still page cleanly", async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Ties", slug: `orders-ties-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  try {
    const [p] = await db
      .insert(customers)
      .values({ clientId: c!.id, waId: "923001000009" })
      .returning({ id: customers.id });
    for (let i = 0; i < 5; i++) await order(c!.id, p!.id, "completed", 0);
    const seen: string[] = [];
    let cursor: Awaited<ReturnType<typeof listOrders>>["next"] = null;
    do {
      const page = await withTenant(db, c!.id, (tx) =>
        listOrders(tx, { filter: "completed", pageSize: 2, before: cursor ?? undefined }),
      );
      seen.push(...page.orders.map((o) => o.id));
      cursor = page.next;
    } while (cursor);
    assert.equal(seen.length, 5);
    assert.equal(new Set(seen).size, 5);
  } finally {
    await db.delete(clients).where(eq(clients.id, c!.id));
  }
});

test("moving an order forward changes its stage and its updated time", async () => {
  const id = await order(a, customerA, "new", 200);
  const before = (await statusOf(id)).updatedAt;
  assert.deepEqual(await change(id, "new", "preparing"), { ok: true });
  const after = await statusOf(id);
  assert.equal(after.status, "preparing");
  assert.ok(after.updatedAt >= before);
  assert.deepEqual(await change(id, "preparing", "ready"), { ok: true });
  assert.deepEqual(await change(id, "ready", "completed"), { ok: true });
  assert.equal((await statusOf(id)).status, "completed");
});

test("an order can be cancelled before it is completed, never after", async () => {
  const early = await order(a, customerA, "preparing", 201);
  assert.deepEqual(await change(early, "preparing", "cancelled"), { ok: true });
  const finished = await order(a, customerA, "completed", 202);
  assert.deepEqual(await change(finished, "completed", "cancelled"), {
    ok: false,
    reason: "not_allowed",
  });
  assert.equal((await statusOf(finished)).status, "completed");
});

test("jumping a stage, going backwards or changing a final order is refused", async () => {
  const id = await order(a, customerA, "new", 203);
  assert.deepEqual(await change(id, "new", "completed"), { ok: false, reason: "not_allowed" });
  assert.deepEqual(await change(id, "new", "ready"), { ok: false, reason: "not_allowed" });
  const ready = await order(a, customerA, "ready", 204);
  assert.deepEqual(await change(ready, "ready", "new"), { ok: false, reason: "not_allowed" });
  assert.equal((await statusOf(id)).status, "new");
});

test("a stale click does nothing: someone else already moved the order", async () => {
  const id = await order(a, customerA, "new", 205);
  assert.deepEqual(await change(id, "new", "preparing"), { ok: true });
  // A second person, still looking at "new", clicks "Cancel".
  assert.deepEqual(await change(id, "new", "cancelled"), { ok: false, reason: "stale" });
  assert.equal((await statusOf(id)).status, "preparing");
});

test("two people clicking at the same moment: exactly one wins", async () => {
  const id = await order(a, customerA, "new", 206);
  const results = await Promise.all([
    change(id, "new", "preparing"),
    change(id, "new", "cancelled"),
    change(id, "new", "preparing"),
  ]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => !r.ok && r.reason === "stale").length, 2);
});

test("an order that does not exist is not found", async () => {
  assert.deepEqual(await change("00000000-0000-4000-8000-000000000000", "new", "preparing"), {
    ok: false,
    reason: "not_found",
  });
});

test("one business can neither see nor change another's orders", async () => {
  const theirs = await order(b, customerB, "new", 300, [["Secret Item", 1]]);

  const seen = await list("all");
  assert.ok(!seen.orders.some((o) => o.id === theirs));
  assert.ok(!seen.orders.some((o) => o.items.some((i) => i.name === "Secret Item")));

  assert.deepEqual(await change(theirs, "new", "preparing", a), { ok: false, reason: "not_found" });
  assert.equal((await statusOf(theirs)).status, "new");

  // The other business can, of course, change its own.
  assert.deepEqual(await change(theirs, "new", "preparing", b), { ok: true });
});
