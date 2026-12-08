import { createSecretBox } from "@app/core";
import { createDb, storePhoneNumberToken } from "@app/db";

// Usage: echo "<access token>" | pnpm --filter @app/worker set-token <wa_phone_number_id>
// The token is read from stdin so it never appears in shell history or process lists.
const waPhoneNumberId = process.argv[2];
const { DATABASE_URL, ENCRYPTION_KEY } = process.env;
if (!waPhoneNumberId) throw new Error("usage: set-token <wa_phone_number_id> (token on stdin)");
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");
if (!ENCRYPTION_KEY) throw new Error("ENCRYPTION_KEY is required");

let input = "";
for await (const chunk of process.stdin) input += chunk;
const token = input.trim();
if (!token) throw new Error("no token received on stdin");

const { db, sql } = createDb(DATABASE_URL);
const ok = await storePhoneNumberToken(db, waPhoneNumberId, token, createSecretBox(ENCRYPTION_KEY));
await sql.end();
if (!ok) throw new Error(`no phone number with wa_phone_number_id=${waPhoneNumberId}`);
console.log(`token stored (encrypted) for ${waPhoneNumberId}`);
