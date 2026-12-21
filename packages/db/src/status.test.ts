import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import {
  clients,
  conversations,
  customers,
  messages,
  phoneNumbers,
  usageEvents,
} from "./schema.ts";
import { applyStatusUpdate } from "./status.ts";
import { withTenant } from "./tenant.ts";
import { getSpendTodayMicros } from "./usage.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let conversationId: string;
let n = 0;

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Status", slug: `status-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const [p] = await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: `wa-status-${run}`, displayNumber: "+920000000007" })
    .returning({ id: phoneNumbers.id });
  const [cu] = await db
    .insert(customers)
    .values({ clientId, waId: "923001110000" })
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

async function outbound(status: "queued" | "sent" | "delivered" | "read" = "sent") {
  n += 1;
  const waMessageId = `wamid.${run}.out${n}`;
  await db.insert(messages).values({
    clientId,
    conversationId,
    direction: "outbound",
    waMessageId,
    status,
    body: "hi",
  });
  return waMessageId;
}
const apply = (u: Parameters<typeof applyStatusUpdate>[1]) =>
  withTenant(db, clientId, (tx) => applyStatusUpdate(tx, u));
const get = async (wa: string) =>
  (await db.select().from(messages).where(eq(messages.waMessageId, wa)))[0]!;

test("moves forward: sent, delivered, read", async () => {
  const wa = await outbound("sent");
  assert.equal(await apply({ waMessageId: wa, status: "delivered" }), "updated");
  assert.equal((await get(wa)).status, "delivered");
  assert.equal(await apply({ waMessageId: wa, status: "read" }), "updated");
  assert.equal((await get(wa)).status, "read");
});

test("an out-of-order older status is ignored", async () => {
  const wa = await outbound("read");
  assert.equal(await apply({ waMessageId: wa, status: "delivered" }), "ignored");
  assert.equal(await apply({ waMessageId: wa, status: "sent" }), "ignored");
  assert.equal((await get(wa)).status, "read");
});

test("failed applies before delivery and stores the error", async () => {
  const wa = await outbound("sent");
  await apply({ waMessageId: wa, status: "failed", error: "whatsapp_131047: Re-engagement" });
  const m = await get(wa);
  assert.equal(m.status, "failed");
  assert.equal(m.error, "whatsapp_131047: Re-engagement");
});

test("failed after delivered is ignored", async () => {
  const wa = await outbound("delivered");
  assert.equal(await apply({ waMessageId: wa, status: "failed" }), "ignored");
  assert.equal((await get(wa)).status, "delivered");
});

test("pricing category and type are saved", async () => {
  const wa = await outbound("sent");
  await apply({
    waMessageId: wa,
    status: "delivered",
    pricingCategory: "utility",
    pricingType: "regular",
  });
  const m = await get(wa);
  assert.equal(m.pricingCategory, "utility");
  assert.equal(m.pricingType, "regular");
});

test("pricing arriving on an already-known status is still saved", async () => {
  const wa = await outbound("delivered");
  assert.equal(
    await apply({ waMessageId: wa, status: "sent", pricingCategory: "service" }),
    "updated",
  );
  const m = await get(wa);
  assert.equal(m.status, "delivered");
  assert.equal(m.pricingCategory, "service");
});

test("an unknown message id is not_found", async () => {
  assert.equal(await apply({ waMessageId: "wamid.nope", status: "read" }), "not_found");
});

test("inbound messages are never changed by a status", async () => {
  const wa = `wamid.${run}.in1`;
  await db
    .insert(messages)
    .values({ clientId, conversationId, direction: "inbound", waMessageId: wa, body: "x" });
  assert.equal(await apply({ waMessageId: wa, status: "read" }), "not_found");
  assert.equal((await get(wa)).status, "received");
});

// ---------------------------------------------------------------- billable messages

const usageFor = async (wa: string) =>
  (await db.select().from(usageEvents).where(eq(usageEvents.clientId, clientId))).filter(
    (u) => (u.metadata as { waMessageId?: string }).waMessageId === wa,
  );

test("a billable message is recorded once as usage, with its category and chat", async () => {
  const wa = await outbound("queued");
  const res = await apply(
    {
      waMessageId: wa,
      status: "sent",
      billable: true,
      pricingModel: "PMP",
      pricingCategory: "utility",
      pricingType: "regular",
    },
    // no price known yet
  );
  assert.equal(res, "updated");
  const [event] = await usageFor(wa);
  assert.ok(event);
  assert.equal(event.kind, "wa_message");
  assert.equal(event.quantity, 1);
  assert.equal(event.costMicros, null);
  assert.equal(event.conversationId, conversationId);
  assert.deepEqual(event.metadata, {
    waMessageId: wa,
    category: "utility",
    type: "regular",
    pricingModel: "PMP",
  });
});

test("later statuses for the same message do not record it again", async () => {
  const wa = await outbound("sent");
  const billable = { billable: true, pricingCategory: "utility" };
  await apply({ waMessageId: wa, status: "sent", ...billable });
  await apply({ waMessageId: wa, status: "delivered", ...billable });
  await apply({ waMessageId: wa, status: "read", ...billable });
  assert.equal((await usageFor(wa)).length, 1);
});

test("a repeated identical status is still just 'ignored' and records nothing new", async () => {
  const wa = await outbound("sent");
  const update = {
    waMessageId: wa,
    status: "sent" as const,
    billable: true,
    pricingCategory: "utility",
  };
  assert.equal(await apply(update), "updated");
  assert.equal(await apply(update), "ignored");
  assert.equal((await usageFor(wa)).length, 1);
});

test("a free or unmarked message is not recorded as usage", async () => {
  const free = await outbound("sent");
  await apply({
    waMessageId: free,
    status: "delivered",
    billable: false,
    pricingCategory: "service",
    pricingType: "free_customer_service",
  });
  const unmarked = await outbound("sent");
  await apply({ waMessageId: unmarked, status: "delivered", pricingCategory: "service" });
  assert.equal((await usageFor(free)).length, 0);
  assert.equal((await usageFor(unmarked)).length, 0);
});

test("when the price is known it is stored with the event", async () => {
  const wa = await outbound("sent");
  await withTenant(db, clientId, (tx) =>
    applyStatusUpdate(
      tx,
      { waMessageId: wa, status: "sent", billable: true, pricingCategory: "marketing" },
      { costMicros: 10700 },
    ),
  );
  assert.equal((await usageFor(wa))[0]!.costMicros, 10700);
});

test("a status for a message we never sent records nothing", async () => {
  const wa = `wamid.${run}.ghost`;
  assert.equal(await apply({ waMessageId: wa, status: "sent", billable: true }), "not_found");
  assert.equal((await usageFor(wa)).length, 0);
});

test("WhatsApp's own fees do not count toward the daily AI cost ceiling", async () => {
  const before_ = await withTenant(db, clientId, (tx) =>
    getSpendTodayMicros(tx, clientId, "UTC", new Date()),
  );
  const wa = await outbound("sent");
  await withTenant(db, clientId, (tx) =>
    applyStatusUpdate(
      tx,
      { waMessageId: wa, status: "sent", billable: true, pricingCategory: "marketing" },
      { costMicros: 5_000_000 },
    ),
  );
  const after_ = await withTenant(db, clientId, (tx) =>
    getSpendTodayMicros(tx, clientId, "UTC", new Date()),
  );
  assert.equal(after_, before_);
});
