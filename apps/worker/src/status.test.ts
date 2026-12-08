import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createLogger } from "@app/core";
import { messages } from "@app/db";
import { handleStatus } from "./status.ts";
import { setupTestDb } from "./test-helpers.ts";

const t = setupTestDb("status");
const log = createLogger({ service: "test", level: "silent" });

before(() => t.create());
after(() => t.destroy());

async function sentReply(id: string) {
  const inbound = await t.seedInbound(id, "hi", `92300${id.padStart(7, "0")}`);
  const waMessageId = `wamid.${t.run}.reply${id}`;
  await t.db.insert(messages).values({
    clientId: t.tenant.clientId,
    conversationId: inbound.conversationId,
    direction: "outbound",
    waMessageId,
    status: "sent",
    body: "reply",
  });
  return waMessageId;
}

test("applies a delivered status with pricing", async () => {
  const wa = await sentReply("1");
  const out = await handleStatus(
    { db: t.db, log },
    {
      clientId: t.tenant.clientId,
      waMessageId: wa,
      status: "delivered",
      pricingCategory: "service",
      pricingType: "free_customer_service",
    },
    { finalAttempt: false },
  );
  assert.equal(out, "updated");
  const m = (await t.db.select().from(messages).where(eq(messages.waMessageId, wa)))[0]!;
  assert.equal(m.status, "delivered");
  assert.equal(m.pricingCategory, "service");
});

test("an unknown message throws so the job retries, then is dropped on the last attempt", async () => {
  const job = {
    clientId: t.tenant.clientId,
    waMessageId: "wamid.unknown",
    status: "read",
  } as const;
  await assert.rejects(handleStatus({ db: t.db, log }, job, { finalAttempt: false }), /not found/);
  assert.equal(await handleStatus({ db: t.db, log }, job, { finalAttempt: true }), "dropped");
});
