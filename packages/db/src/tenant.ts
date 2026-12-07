import { sql } from "drizzle-orm";
import type { Db } from "./client.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Runs fn in a transaction scoped to one client. Inside it the session acts
 * as the app_tenant role, so row-level security hides every other tenant's rows.
 * Use the plain `db` only for system work that must cross tenants
 * (e.g. resolving the tenant from a webhook's phone_number_id).
 */
export function withTenant<T>(db: Db, clientId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!UUID.test(clientId)) throw new Error("withTenant: clientId must be a UUID");
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local role app_tenant`);
    await tx.execute(sql`select set_config('app.client_id', ${clientId}, true)`);
    return fn(tx);
  });
}
