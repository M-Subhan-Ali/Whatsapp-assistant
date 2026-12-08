import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, phoneNumbers } from "./schema.ts";
import { findTenantByWaPhoneNumberId } from "./tenant-lookup.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const waActive = `wa-active-${run}`;
const waPaused = `wa-paused-${run}`;
let activeId: string;
let pausedId: string;
let phoneRowId: string;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "Active", slug: `lookup-active-${run}`, businessType: "test" },
      { name: "Paused", slug: `lookup-paused-${run}`, businessType: "test", status: "paused" },
    ])
    .returning({ id: clients.id });
  activeId = rows[0]!.id;
  pausedId = rows[1]!.id;
  const phones = await db
    .insert(phoneNumbers)
    .values([
      { clientId: activeId, waPhoneNumberId: waActive, displayNumber: "+920000000001" },
      { clientId: pausedId, waPhoneNumberId: waPaused, displayNumber: "+920000000002" },
    ])
    .returning({ id: phoneNumbers.id, wa: phoneNumbers.waPhoneNumberId });
  phoneRowId = phones.find((p) => p.wa === waActive)!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, activeId));
  await db.delete(clients).where(eq(clients.id, pausedId));
  await sql.end();
});

test("finds the tenant for a known phone_number_id", async () => {
  const ref = await findTenantByWaPhoneNumberId(db, waActive);
  assert.deepEqual(ref, { clientId: activeId, phoneNumberId: phoneRowId });
});

test("returns null for an unknown phone_number_id", async () => {
  assert.equal(await findTenantByWaPhoneNumberId(db, "does-not-exist"), null);
});

test("returns null when the client is paused", async () => {
  assert.equal(await findTenantByWaPhoneNumberId(db, waPaused), null);
});
