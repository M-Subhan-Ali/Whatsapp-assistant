import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { getChangeMarker } from "./change-marker.ts";
import {
  clients,
  conversations,
  customers,
  handoffs,
  messages,
  orders,
  phoneNumbers,
} from "./schema.ts";
import { withTenant } from "./tenant.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);

let a: string;
let b: string;
let phoneA: string;
let customerA: string;
let conversationA: string;
let n = 0;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "MarkerA", slug: `marker-a-${run}`, businessType: "test" },
      { name: "MarkerB", slug: `marker-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
  const [phone] = await db
    .insert(phoneNumbers)
    .values({ clientId: a, waPhoneNumberId: `wa-marker-a-${run}`, displayNumber: "+920000000041" })
    .returning({ id: phoneNumbers.id });
  phoneA = phone!.id;
  const [c] = await db
    .insert(customers)
    .values({ clientId: a, waId: `92311${run}`.slice(0, 15), name: "Ali" })
    .returning({ id: customers.id });
  customerA = c!.id;
  const [conv] = await db
    .insert(conversations)
    .values({ clientId: a, customerId: customerA, phoneNumberId: phoneA })
    .returning({ id: conversations.id });
  conversationA = conv!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, a));
  await db.delete(clients).where(eq(clients.id, b));
  await sql.end();
});

const marker = (clientId: string) => withTenant(db, clientId, (tx) => getChangeMarker(tx));

test("the marker is stable while nothing happens", async () => {
  assert.equal(await marker(a), await marker(a));
});

test("a new message, order or handoff changes it, and so does an order's status", async () => {
  let before = await marker(a);

  n += 1;
  await db.insert(messages).values({
    clientId: a,
    conversationId: conversationA,
    direction: "inbound",
    waMessageId: `wamid.marker.${run}.${n}`,
    type: "text",
    body: "hi",
  });
  let after = await marker(a);
  assert.notEqual(after, before, "message");
  before = after;

  const [o] = await db
    .insert(orders)
    .values({ clientId: a, customerId: customerA, status: "new", totalMinor: 100 })
    .returning({ id: orders.id });
  after = await marker(a);
  assert.notEqual(after, before, "new order");
  before = after;

  await db
    .update(orders)
    .set({ status: "preparing", updatedAt: new Date() })
    .where(eq(orders.id, o!.id));
  after = await marker(a);
  assert.notEqual(after, before, "order status");
  before = after;

  const [h] = await db
    .insert(handoffs)
    .values({ clientId: a, conversationId: conversationA, reason: "complaint" })
    .returning({ id: handoffs.id });
  after = await marker(a);
  assert.notEqual(after, before, "new handoff");
  before = after;

  await db.update(handoffs).set({ resolvedAt: new Date() }).where(eq(handoffs.id, h!.id));
  after = await marker(a);
  assert.notEqual(after, before, "resolved handoff");
});

test("one business's activity never changes another's marker", async () => {
  const quiet = await marker(b);
  n += 1;
  await db.insert(messages).values({
    clientId: a,
    conversationId: conversationA,
    direction: "inbound",
    waMessageId: `wamid.marker.${run}.${n}`,
    type: "text",
    body: "again",
  });
  assert.equal(await marker(b), quiet);
});
