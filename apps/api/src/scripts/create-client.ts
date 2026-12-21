import { createDb } from "@app/db";
import { createBusiness } from "../admin/clients.ts";

// Usage:
//   pnpm --filter @app/api create-client <slug> "<Business name>" <type> [timezone] [language] [daily-limit-usd]
// Example:
//   pnpm --filter @app/api create-client biryani-house "Biryani House" restaurant Asia/Karachi ur 5
// Then give the owner a login with create-staff, and connect their WhatsApp number.
const [slug, name, businessType, timezone, defaultLanguage, dailyLimitUsd] = process.argv.slice(2);
const { DATABASE_URL } = process.env;
if (!slug || !name || !businessType) {
  throw new Error(
    'usage: create-client <slug> "<name>" <type> [timezone] [language] [daily-limit-usd]',
  );
}
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");

const { db, sql } = createDb(DATABASE_URL);
const result = await createBusiness(db, {
  slug,
  name,
  businessType,
  timezone,
  defaultLanguage,
  dailyLimitUsd,
});
await sql.end();
if (!result.ok) throw new Error(result.message);
console.log(`created business "${name}" (${result.slug})`);
