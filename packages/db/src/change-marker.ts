import { sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";

/**
 * A short fingerprint of everything the dashboard screens show: orders, chats, messages,
 * handoffs and bookings. It changes whenever one of them is added or changed, so a page can
 * ask "has anything happened?" cheaply instead of reloading itself blindly. Runs inside
 * withTenant, so it only ever looks at one business's rows. The value is a hash and says
 * nothing about the data behind it.
 */
export async function getChangeMarker(tx: Tx): Promise<string> {
  const [row] = await tx.execute<{ marker: string }>(sql`
    select md5(concat_ws('|',
      (select count(*) || ':' || coalesce(max(updated_at)::text, '') from orders),
      (select count(*) || ':' || coalesce(max(updated_at)::text, '') from conversations),
      (select count(*) || ':' || coalesce(max(created_at)::text, '') from messages),
      (select count(*) || ':' || coalesce(max(created_at)::text, '') || ':' || count(resolved_at)
         from handoffs),
      (select count(*) || ':' || coalesce(max(created_at)::text, '') from bookings)
    )) as marker
  `);
  return row!.marker;
}
