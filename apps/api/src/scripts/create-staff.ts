import { createDb } from "@app/db";
import { createStaffAccount } from "../owner/accounts.ts";

// Usage:
//   echo "<password>" | pnpm --filter @app/api create-staff <business-slug> <email> <owner|staff>
// The password is read from stdin so it never appears in shell history or process lists.
const [businessSlug, email, role] = process.argv.slice(2);
const { DATABASE_URL } = process.env;
if (!businessSlug || !email || (role !== "owner" && role !== "staff")) {
  throw new Error("usage: create-staff <business-slug> <email> <owner|staff>  (password on stdin)");
}
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");

let input = "";
for await (const chunk of process.stdin) input += chunk;
const password = input.replace(/\r?\n$/, "");
if (!password) throw new Error("no password received on stdin");

const { db, sql } = createDb(DATABASE_URL);
const result = await createStaffAccount(db, { businessSlug, email, role, password });
await sql.end();
if (!result.ok) throw new Error(result.message);
console.log(`created ${role} login for ${email} (${businessSlug})`);
