import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { knowledgeItems } from "./schema.ts";

/**
 * The services a customer can book. A service is a menu-and-knowledge entry of kind "service";
 * what makes it bookable is a length. Opening hours decide WHEN it can be booked (see
 * fitsOpeningHours in @app/core), and the buffer is free time kept after each booking.
 * Call inside withTenant so only this business's services are seen.
 */

export type BookableService = {
  id: string;
  name: string;
  description: string | null;
  /** In paisa. Null when the service is priced on enquiry. */
  priceMinor: number | null;
  durationMinutes: number;
  /** Minutes kept free after a booking before the next one can start. */
  bufferMinutes: number;
  /** Other names customers use for it. */
  aliases: string[];
};

/** Services that are switched on and have a length, by name. */
export async function listBookableServices(tx: Tx): Promise<BookableService[]> {
  const rows = await tx
    .select()
    .from(knowledgeItems)
    .where(
      and(
        eq(knowledgeItems.kind, "service"),
        eq(knowledgeItems.available, true),
        isNotNull(knowledgeItems.durationMinutes),
      ),
    )
    .orderBy(asc(knowledgeItems.name));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    priceMinor: r.priceMinor,
    durationMinutes: r.durationMinutes!,
    bufferMinutes: r.bufferMinutes,
    aliases:
      ((r.data as { aliases?: unknown })?.aliases as unknown[] | undefined)?.map(String) ?? [],
  }));
}
