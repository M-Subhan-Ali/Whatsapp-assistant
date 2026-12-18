import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { bookings, conversations } from "./schema.ts";

/**
 * Making bookings. One business has one calendar: no two live bookings may overlap, where a
 * booking occupies its start until its "blocked until" moment (its end plus the gap kept after
 * it). Pending and confirmed bookings hold their time; cancelled and done ones do not.
 * Everything runs inside withTenant, so a business only ever sees its own calendar.
 */

/** The statuses that hold a time on the calendar. */
export const HOLDING_STATUSES = ["pending", "confirmed"] as const;

/** The database rule that no two live bookings of a business may overlap (see migration 0012). */
export const NO_OVERLAP_CONSTRAINT = "bookings_no_overlap";

/**
 * Did the database refuse a write because it would double-book a time? Drizzle wraps the
 * Postgres error, so the original is one level down ("23P01" is an exclusion violation).
 */
export function isOverlapViolation(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string; constraint_name?: string } } | null)?.cause;
  const direct = error as { code?: string; constraint_name?: string } | null;
  const found = cause?.code ? cause : direct;
  return found?.code === "23P01" && found.constraint_name === NO_OVERLAP_CONSTRAINT;
}

export type BusySpan = { start: Date; end: Date };

/** Time already taken that touches the window from `from` to `to`, for finding free slots. */
export async function listBusyRanges(
  tx: Tx,
  window: { from: Date; to: Date },
): Promise<BusySpan[]> {
  const rows = await tx
    .select({ start: bookings.startsAt, end: bookings.blockedUntil })
    .from(bookings)
    .where(
      and(
        inArray(bookings.status, [...HOLDING_STATUSES]),
        lt(bookings.startsAt, window.to),
        gt(bookings.blockedUntil, window.from),
      ),
    );
  return rows;
}

/** The live booking this chat already has for this service at exactly this time, if any. */
export async function findHeldBooking(
  tx: Tx,
  input: { conversationId: string; serviceId: string; startsAt: Date },
): Promise<{ id: string; startsAt: Date; endsAt: Date } | null> {
  const [row] = await tx
    .select({ id: bookings.id, startsAt: bookings.startsAt, endsAt: bookings.endsAt })
    .from(bookings)
    .where(
      and(
        eq(bookings.conversationId, input.conversationId),
        eq(bookings.serviceId, input.serviceId),
        eq(bookings.startsAt, input.startsAt),
        inArray(bookings.status, [...HOLDING_STATUSES]),
      ),
    )
    .limit(1);
  return row ?? null;
}

export type NewBooking = {
  clientId: string;
  conversationId: string;
  serviceId: string;
  startsAt: Date;
  /** When the service itself finishes. */
  endsAt: Date;
  /** When the calendar is free again: endsAt plus the service's gap. */
  blockedUntil: Date;
  notes?: string | null;
};

export type CreateBookingResult =
  | { ok: true; bookingId: string; alreadyBooked: boolean }
  | { ok: false; error: "slot_taken" | "conversation_not_found" };

/**
 * Books a time as "pending". Safe to call twice for the same chat, service and start: the second
 * call returns the booking already made. If another booking holds any of the time, nothing is
 * created and the result says "slot_taken".
 *
 * Two customers asking for the same slot at the same moment is handled by a lock on this
 * business's calendar, taken for the length of the transaction, so the check and the insert
 * cannot interleave.
 */
export async function createBooking(tx: Tx, input: NewBooking): Promise<CreateBookingResult> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`bookings:${input.clientId}`}, 0))`,
  );

  const [conversation] = await tx
    .select({ customerId: conversations.customerId })
    .from(conversations)
    .where(eq(conversations.id, input.conversationId));
  if (!conversation) return { ok: false, error: "conversation_not_found" };

  const same = await findHeldBooking(tx, input);
  if (same) return { ok: true, bookingId: same.id, alreadyBooked: true };

  const [clash] = await tx
    .select({ id: bookings.id })
    .from(bookings)
    .where(
      and(
        inArray(bookings.status, [...HOLDING_STATUSES]),
        lt(bookings.startsAt, input.blockedUntil),
        gt(bookings.blockedUntil, input.startsAt),
      ),
    )
    .limit(1);
  if (clash) return { ok: false, error: "slot_taken" };

  // The checks above and the lock make a clash unlikely; the database rule is the last word.
  // The insert runs in a savepoint, so a refusal rolls back only itself and the caller's
  // transaction stays usable.
  try {
    const row = await tx.transaction(async (savepoint) => {
      const [created] = await savepoint
        .insert(bookings)
        .values({
          clientId: input.clientId,
          customerId: conversation.customerId,
          conversationId: input.conversationId,
          serviceId: input.serviceId,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          blockedUntil: input.blockedUntil,
          notes: input.notes?.slice(0, 500) ?? null,
        })
        .returning({ id: bookings.id });
      return created!;
    });
    return { ok: true, bookingId: row.id, alreadyBooked: false };
  } catch (error) {
    if (isOverlapViolation(error)) return { ok: false, error: "slot_taken" };
    throw error;
  }
}
