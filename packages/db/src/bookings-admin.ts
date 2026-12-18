import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { HOLD_MINUTES } from "./bookings.ts";
import { bookings, customers, knowledgeItems } from "./schema.ts";

/**
 * The owner's view of the booking calendar, and the few things they can do to a booking. This is
 * separate from the assistant's own booking code (bookings.ts): there the customer must agree to
 * everything; here it is the business running its own day. Everything runs inside withTenant.
 */

export type BookingStatus = (typeof bookings.$inferSelect)["status"];

export type CalendarBooking = {
  id: string;
  status: BookingStatus;
  /** A pending hold whose 30 minutes have run out: it no longer holds the time. */
  holdExpired: boolean;
  startsAt: Date;
  endsAt: Date;
  serviceName: string | null;
  notes: string | null;
  customerName: string | null;
  customerWaId: string;
  /** The chat it was made in, if it was made through the assistant. */
  conversationId: string | null;
};

/** Bookings that start in [from, to), soonest first, whatever their status. */
export async function listBookingsInRange(
  tx: Tx,
  range: { from: Date; to: Date },
): Promise<CalendarBooking[]> {
  return tx
    .select({
      id: bookings.id,
      status: bookings.status,
      holdExpired: sql<boolean>`(${bookings.status} = 'pending' and ${bookings.createdAt} <= now() - make_interval(mins => ${HOLD_MINUTES}))`,
      startsAt: bookings.startsAt,
      endsAt: bookings.endsAt,
      serviceName: knowledgeItems.name,
      notes: bookings.notes,
      customerName: customers.name,
      customerWaId: customers.waId,
      conversationId: bookings.conversationId,
    })
    .from(bookings)
    .innerJoin(customers, eq(customers.id, bookings.customerId))
    .leftJoin(knowledgeItems, eq(knowledgeItems.id, bookings.serviceId))
    .where(and(gte(bookings.startsAt, range.from), lt(bookings.startsAt, range.to)))
    .orderBy(asc(bookings.startsAt), asc(bookings.id));
}

export type BookingActionResult =
  | { ok: true; conversationId: string | null }
  | {
      ok: false;
      reason: "not_found" | "already_cancelled" | "finished" | "not_confirmed" | "not_started";
    };

async function lockBooking(tx: Tx, id: string) {
  const [row] = await tx
    .select({
      id: bookings.id,
      status: bookings.status,
      startsAt: bookings.startsAt,
      conversationId: bookings.conversationId,
    })
    .from(bookings)
    .where(eq(bookings.id, id))
    .for("update");
  return row ?? null;
}

/**
 * The owner cancels a booking, held or confirmed. The time is free again at once. Cancelling
 * twice is reported, not repeated, and a finished booking cannot be cancelled. The customer is
 * not told by this call.
 */
export async function ownerCancelBooking(tx: Tx, id: string): Promise<BookingActionResult> {
  const row = await lockBooking(tx, id);
  if (!row) return { ok: false, reason: "not_found" };
  if (row.status === "cancelled") return { ok: false, reason: "already_cancelled" };
  if (row.status === "done") return { ok: false, reason: "finished" };
  await tx.update(bookings).set({ status: "cancelled" }).where(eq(bookings.id, id));
  return { ok: true, conversationId: row.conversationId };
}

/**
 * Marks a confirmed booking as done, once its start time has come. A hold nobody confirmed is
 * not an appointment, and a booking cannot be done before it begins.
 */
export async function markBookingDone(tx: Tx, id: string, now: Date): Promise<BookingActionResult> {
  const row = await lockBooking(tx, id);
  if (!row) return { ok: false, reason: "not_found" };
  if (row.status === "done") return { ok: false, reason: "finished" };
  if (row.status !== "confirmed") return { ok: false, reason: "not_confirmed" };
  if (row.startsAt > now) return { ok: false, reason: "not_started" };
  await tx.update(bookings).set({ status: "done" }).where(eq(bookings.id, id));
  return { ok: true, conversationId: row.conversationId };
}
