import { eq } from "drizzle-orm";
import {
  clients,
  createDb,
  DEMO_CLIENT,
  DEMO_KNOWLEDGE,
  importKnowledge,
  phoneNumbers,
  withTenant,
} from "@app/db";

// Usage: pnpm --filter @app/worker seed-demo [wa_phone_number_id]
// Creates (or updates) the demo business and its menu, hours and policies. Safe to re-run.
const waPhoneNumberId = process.argv[2] ?? "demo-phone-number-id";
const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");

const { db, sql } = createDb(DATABASE_URL);

let [client] = await db.select().from(clients).where(eq(clients.slug, DEMO_CLIENT.slug));
if (!client)
  [client] = await db
    .insert(clients)
    .values({ ...DEMO_CLIENT })
    .returning();

const [phone] = await db
  .select()
  .from(phoneNumbers)
  .where(eq(phoneNumbers.waPhoneNumberId, waPhoneNumberId));
if (!phone) {
  await db
    .insert(phoneNumbers)
    .values({ clientId: client!.id, waPhoneNumberId, displayNumber: "+920000000000" });
}

const result = await withTenant(db, client!.id, (tx) =>
  importKnowledge(tx, client!.id, DEMO_KNOWLEDGE, { prune: true }),
);
await sql.end();
console.log(
  `demo business "${DEMO_CLIENT.name}" ready (phone number id: ${waPhoneNumberId})`,
  result,
);
