import { createDb } from "@app/db";
import { setDailyLimit } from "../admin/clients.ts";

// Usage:
//   pnpm --filter @app/api set-daily-limit <business-slug> <dollars|none>
// Example: set-daily-limit biryani-house 5     (five US dollars of AI and speech a day)
const [slug, dailyLimitUsd] = process.argv.slice(2);
const { DATABASE_URL } = process.env;
if (!slug || dailyLimitUsd === undefined) {
  throw new Error("usage: set-daily-limit <business-slug> <dollars|none>");
}
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");

const { db, sql } = createDb(DATABASE_URL);
const result = await setDailyLimit(db, { slug, dailyLimitUsd });
await sql.end();
if (!result.ok) throw new Error(result.message);
console.log(
  result.cents === null
    ? `removed the daily limit for ${slug}`
    : `daily limit for ${slug} is now $${(result.cents / 100).toFixed(2)}`,
);
