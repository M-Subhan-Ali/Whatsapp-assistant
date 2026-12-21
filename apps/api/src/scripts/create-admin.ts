import { createDb } from "@app/db";
import { createAdminAccount } from "../admin/accounts.ts";

// Usage:
//   echo "<password>" | pnpm --filter @app/api create-admin <email>
// Creates a login for the platform admin site (/admin). The password is read from stdin so it
// never appears in shell history or process lists. Admins belong to no business.
const [email] = process.argv.slice(2);
const { DATABASE_URL } = process.env;
if (!email) throw new Error("usage: create-admin <email>  (password on stdin)");
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");

let input = "";
for await (const chunk of process.stdin) input += chunk;
const password = input.replace(/\r?\n$/, "");
if (!password) throw new Error("no password received on stdin");

const { db, sql } = createDb(DATABASE_URL);
const result = await createAdminAccount(db, { email, password });
await sql.end();
if (!result.ok) throw new Error(result.message);
console.log(`created admin login for ${email}`);
