import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, phoneNumbers } from "./schema.ts";
import { storePhoneNumberToken, type SecretBox } from "./tokens.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const wa = `wa-token-${run}`;
let clientId: string;

// Test double: reversible, but visibly not the plaintext.
const box: SecretBox = {
  encrypt: (plain, aad) => `enc(${aad}):${Buffer.from(plain).toString("hex")}`,
  decrypt: (blob) => Buffer.from(blob.split(":")[1]!, "hex").toString(),
};

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Tokens", slug: `tokens-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  await db
    .insert(phoneNumbers)
    .values({ clientId, waPhoneNumberId: wa, displayNumber: "+920000000006" });
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

test("stores the token encrypted and bound to the phone number id", async () => {
  assert.equal(await storePhoneNumberToken(db, wa, "EAAG-secret", box), true);
  const [row] = await db.select().from(phoneNumbers).where(eq(phoneNumbers.waPhoneNumberId, wa));
  assert.ok(row!.accessTokenEncrypted);
  assert.ok(!row!.accessTokenEncrypted.includes("EAAG-secret"));
  assert.ok(row!.accessTokenEncrypted.startsWith(`enc(${wa})`));
  assert.equal(box.decrypt(row!.accessTokenEncrypted, wa), "EAAG-secret");
});

test("returns false for an unknown phone number", async () => {
  assert.equal(await storePhoneNumberToken(db, "no-such-number", "x", box), false);
});
