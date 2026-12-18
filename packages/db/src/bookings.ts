import { and, asc, desc, eq, gt, inArray, lt, ne, or, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { bookings, conversations, knowledgeItems, messages } from "./schema.ts";

/**
 * Making bookings. One business has one calendar: no two live bookings may overlap, where a
 * booking occupies its start until its "blocked until" moment (its end plus the gap kept after
 * it). Pending and confirmed bookings hold their time; cancelled and done ones do not.
 *
 * A booking starts as a pending HOLD. It becomes confirmed only after the customer has seen the
 * summary and answered with an explicit yes (confirmBooking). A hold nobody confirms is given up
 * after HOLD_MINUTES, so an abandoned chat cannot block a time for long.
 *
 * Everything runs inside withTenant, so a business only ever sees its own calendar.
 */

/** The statuses that hold a time on the calendar. */
export const HOLDING_STATUSES = ["pending", "confirmed"] as const;

/** How long an unconfirmed hold keeps its time. */
export const HOLD_MINUTES = 30;

/**
 * Does this booking still hold its time right now? A confirmed one always does; a pending one
 * only while its hold has not run out. Uses the database clock, like every other timestamp here.
 */
const holdsTime = or(
  eq(bookings.status, "confirmed"),
  and(
    eq(bookings.status, "pending"),
    gt(bookings.createdAt, sql`now() - make_interval(mins => ${HOLD_MINUTES})`),
  ),
)!;

/** Gives up holds that nobody confirmed in time, so their times are free again. */
export async function expireStaleHolds(tx: Tx): Promise<number> {
  const expired = await tx
    .update(bookings)
    .set({ status: "cancelled" })
    .where(
      and(
        eq(bookings.status, "pending"),
        sql`${bookings.createdAt} <= now() - make_interval(mins => ${HOLD_MINUTES})`,
      ),
    )
    .returning({ id: bookings.id });
  return expired.length;
}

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
      and(holdsTime, lt(bookings.startsAt, window.to), gt(bookings.blockedUntil, window.from)),
    );
  return rows;
}

/** The live booking this chat already has for this service at exactly this time, if any. */
export async function findHeldBooking(
  tx: Tx,
  input: { conversationId: string; serviceId: string; startsAt: Date },
): Promise<{
  id: string;
  startsAt: Date;
  endsAt: Date;
  status: (typeof bookings.$inferSelect)["status"];
} | null> {
  const [row] = await tx
    .select({
      id: bookings.id,
      startsAt: bookings.startsAt,
      endsAt: bookings.endsAt,
      status: bookings.status,
    })
    .from(bookings)
    .where(
      and(
        eq(bookings.conversationId, input.conversationId),
        eq(bookings.serviceId, input.serviceId),
        eq(bookings.startsAt, input.startsAt),
        holdsTime,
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
  | {
      ok: true;
      bookingId: string;
      alreadyBooked: boolean;
      /** "pending" for a new hold; the existing booking's status if it was already made. */
      status: (typeof bookings.$inferSelect)["status"];
    }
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

  // Holds nobody confirmed in time no longer count, and must not trip the database rule.
  await expireStaleHolds(tx);

  const [conversation] = await tx
    .select({ customerId: conversations.customerId })
    .from(conversations)
    .where(eq(conversations.id, input.conversationId));
  if (!conversation) return { ok: false, error: "conversation_not_found" };

  const same = await findHeldBooking(tx, input);
  if (same) return { ok: true, bookingId: same.id, alreadyBooked: true, status: same.status };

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
    return { ok: true, bookingId: row.id, alreadyBooked: false, status: "pending" };
  } catch (error) {
    if (isOverlapViolation(error)) return { ok: false, error: "slot_taken" };
    throw error;
  }
}

// ---------------------------------------------------------------- confirming and cancelling

export type BookingDetails = {
  id: string;
  status: (typeof bookings.$inferSelect)["status"];
  startsAt: Date;
  endsAt: Date;
  serviceName: string | null;
  notes: string | null;
};

const detailColumns = {
  id: bookings.id,
  status: bookings.status,
  startsAt: bookings.startsAt,
  endsAt: bookings.endsAt,
  serviceName: knowledgeItems.name,
  notes: bookings.notes,
};

/** Pending holds in this chat that are still waiting for the customer's yes, soonest first. */
export async function listHeldForChat(tx: Tx, conversationId: string): Promise<BookingDetails[]> {
  return tx
    .select(detailColumns)
    .from(bookings)
    .leftJoin(knowledgeItems, eq(knowledgeItems.id, bookings.serviceId))
    .where(
      and(eq(bookings.conversationId, conversationId), eq(bookings.status, "pending"), holdsTime),
    )
    .orderBy(asc(bookings.startsAt));
}

/**
 * This customer's bookings that have not finished yet (pending holds and confirmed ones),
 * across all of their chats, soonest first.
 */
export async function listCustomerBookings(
  tx: Tx,
  input: { conversationId: string; now: Date },
): Promise<BookingDetails[]> {
  const [conversation] = await tx
    .select({ customerId: conversations.customerId })
    .from(conversations)
    .where(eq(conversations.id, input.conversationId));
  if (!conversation) return [];
  return tx
    .select(detailColumns)
    .from(bookings)
    .leftJoin(knowledgeItems, eq(knowledgeItems.id, bookings.serviceId))
    .where(
      and(
        eq(bookings.customerId, conversation.customerId),
        holdsTime,
        gt(bookings.endsAt, input.now),
      ),
    )
    .orderBy(asc(bookings.startsAt));
}

export type BookingChangeResult =
  | { ok: true; already: boolean; booking: BookingDetails }
  /** `error` is plain language for the model: what went wrong and what to do next. */
  | { ok: false; error: string };

/**
 * Why the customer has not yet agreed to a booking, or null if they have. They must have SEEN
 * the summary (a real reply after the hold was made) and answered after it with a typed or
 * tapped explicit yes. A voice note is never enough, because it can be misheard.
 */
async function agreementProblem(
  tx: Tx,
  conversationId: string,
  holdMadeAt: Date,
  isYes: (text: string) => boolean,
): Promise<string | null> {
  const [shown] = await tx
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, "outbound"),
        ne(messages.type, "notice"),
        gt(messages.createdAt, holdMadeAt),
      ),
    )
    .orderBy(asc(messages.createdAt))
    .limit(1);
  if (!shown) {
    return "The customer has not seen the booking summary yet. Send it, ask them to confirm, and call confirm_booking on their next message.";
  }

  const [latest] = await tx
    .select({ type: messages.type, body: messages.body, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.direction, "inbound")))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  if (!latest || latest.createdAt <= shown.createdAt) {
    return "The customer has not answered since the booking summary was shown. Wait for their reply.";
  }
  if (latest.type === "audio") {
    return "The customer's latest message is a voice note; a spoken yes is not enough because it can be misheard. Ask them to tap Confirm or type YES.";
  }
  if (!latest.body || !isYes(latest.body)) {
    return "The customer has not said an explicit yes to the booking. Show the summary and ask them to confirm.";
  }
  return null;
}

async function bookingDetails(tx: Tx, id: string): Promise<BookingDetails> {
  const [row] = await tx
    .select(detailColumns)
    .from(bookings)
    .leftJoin(knowledgeItems, eq(knowledgeItems.id, bookings.serviceId))
    .where(eq(bookings.id, id));
  return row!;
}

/**
 * Confirms a held booking, but only on the customer's own explicit yes (see agreementProblem).
 * Confirming twice is harmless. A hold that ran out, or was cancelled, cannot be confirmed: the
 * time may have gone to someone else, so a new one has to be made.
 */
export async function confirmBooking(
  tx: Tx,
  input: { conversationId: string; bookingId: string; isYes: (text: string) => boolean },
): Promise<BookingChangeResult> {
  await expireStaleHolds(tx);
  const [row] = await tx
    .select({ id: bookings.id, status: bookings.status, createdAt: bookings.createdAt })
    .from(bookings)
    .where(and(eq(bookings.id, input.bookingId), eq(bookings.conversationId, input.conversationId)))
    .for("update");
  if (!row) {
    return {
      ok: false,
      error: "No such booking in this chat. Use my_bookings to see the customer's bookings.",
    };
  }
  if (row.status === "confirmed") {
    return { ok: true, already: true, booking: await bookingDetails(tx, row.id) };
  }
  if (row.status !== "pending") {
    const why =
      row.status === "cancelled"
        ? `cancelled, or its ${HOLD_MINUTES}-minute hold ran out`
        : "already finished";
    return {
      ok: false,
      error: `That booking is ${why}. If the customer still wants it, use check_slots and make a new booking.`,
    };
  }

  const problem = await agreementProblem(tx, input.conversationId, row.createdAt, input.isYes);
  if (problem) return { ok: false, error: problem };

  await tx.update(bookings).set({ status: "confirmed" }).where(eq(bookings.id, row.id));
  return { ok: true, already: false, booking: await bookingDetails(tx, row.id) };
}

/**
 * Cancels one of this customer's own bookings (a hold or a confirmed one) that has not started.
 * Cancelling twice is harmless, and a customer can never cancel someone else's booking.
 */
export async function cancelBooking(
  tx: Tx,
  input: { conversationId: string; bookingId: string; now: Date },
): Promise<BookingChangeResult> {
  const [conversation] = await tx
    .select({ customerId: conversations.customerId })
    .from(conversations)
    .where(eq(conversations.id, input.conversationId));
  const [row] = conversation
    ? await tx
        .select({ id: bookings.id, status: bookings.status, startsAt: bookings.startsAt })
        .from(bookings)
        .where(
          and(eq(bookings.id, input.bookingId), eq(bookings.customerId, conversation.customerId)),
        )
        .for("update")
    : [];
  if (!row) {
    return {
      ok: false,
      error: "No such booking for this customer. Use my_bookings to see their bookings.",
    };
  }
  if (row.status === "cancelled") {
    return { ok: true, already: true, booking: await bookingDetails(tx, row.id) };
  }
  if (row.status === "done" || row.startsAt <= input.now) {
    return {
      ok: false,
      error:
        "That booking has already started or finished, so it cannot be cancelled here. Hand the chat to the owner if the customer needs help.",
    };
  }
  await tx.update(bookings).set({ status: "cancelled" }).where(eq(bookings.id, row.id));
  return { ok: true, already: false, booking: await bookingDetails(tx, row.id) };
}
