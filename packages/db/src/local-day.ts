import { sql } from "drizzle-orm";

/**
 * SQL for "midnight at the start of today" in a business's own timezone. "Today" on the owner's
 * dashboard, and a client's daily AI budget, both reset when the owner's day does, not at
 * midnight UTC.
 */
export function startOfLocalDay(now: Date, timeZone: string) {
  return sql`(date_trunc('day', ${now.toISOString()}::timestamptz at time zone ${timeZone}) at time zone ${timeZone})`;
}

/** SQL for midnight at the end of today (the start of tomorrow) in the business's timezone. */
export function endOfLocalDay(now: Date, timeZone: string) {
  return sql`((date_trunc('day', ${now.toISOString()}::timestamptz at time zone ${timeZone}) + interval '1 day') at time zone ${timeZone})`;
}
