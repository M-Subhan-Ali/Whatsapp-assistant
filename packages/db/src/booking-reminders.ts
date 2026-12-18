import { and, eq, lte, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { withTenant, type Tx } from "./tenant.ts";
import {
  bookingReminders,
  bookings,
  clients,
  conversations,
  customers,
  knowledgeItems,
  phoneNumbers,
} from "./schema.ts";

/**
 * Reminding customers about a confirmed booking shortly before it. One reminder per booking (the
 * unique key on booking_id), written by a timer and sent by the worker, which records the outcome.
 * The rules for "shortly before" live with the template text in @app/core; the numbers are passed
 * in so this file does not depend on it.
 */

/** After this many failed sends the reminder is given up on. */
export const MAX_REMINDER_ATTEMPTS = 5;

/**
 * Queues a reminder for every confirmed booking that is now due one: it starts within `leadMinutes`
 * from now, has not started, and was made at least `minBookedAheadMinutes` before it starts (so a
 * booking made an hour ago is not "reminded"). Safe to run as often as you like. Returns how many
 * were newly queued. It looks across businesses, so it finds them with the plain database and
 * writes each one inside withTenant.
 */
export async function queueDueBookingReminders(
  db: Db,
  opts: { now: Date; leadMinutes: number; minBookedAheadMinutes: number; limit?: number },
): Promise<number> {
  const now = opts.now.toISOString();
  const due = await db
    .select({ id: bookings.id, clientId: bookings.clientId })
    .from(bookings)
    .where(
      and(
        eq(bookings.status, "confirmed"),
        sql`${bookings.startsAt} > ${now}::timestamptz`,
        sql`${bookings.startsAt} <= ${now}::timestamptz + make_interval(mins => ${opts.leadMinutes})`,
        sql`${bookings.createdAt} <= ${bookings.startsAt} - make_interval(mins => ${opts.minBookedAheadMinutes})`,
        sql`not exists (select 1 from booking_reminders r where r.booking_id = ${bookings.id})`,
      ),
    )
    .limit(opts.limit ?? 200);

  let queued = 0;
  for (const booking of due) {
    const added = await withTenant(db, booking.clientId, (tx) =>
      tx
        .insert(bookingReminders)
        .values({ clientId: booking.clientId, bookingId: booking.id })
        .onConflictDoNothing({ target: bookingReminders.bookingId })
        .returning({ id: bookingReminders.id }),
    );
    if (added.length > 0) queued += 1;
  }
  return queued;
}

export type DueReminder = { id: string; clientId: string };

/** Reminders ready to send, oldest first, across all businesses (system work, plain database). */
export async function listDueBookingReminders(
  db: Db,
  opts: { now: Date; limit?: number },
): Promise<DueReminder[]> {
  return db
    .select({ id: bookingReminders.id, clientId: bookingReminders.clientId })
    .from(bookingReminders)
    .where(
      and(eq(bookingReminders.status, "pending"), lte(bookingReminders.nextAttemptAt, opts.now)),
    )
    .orderBy(bookingReminders.createdAt)
    .limit(opts.limit ?? 20);
}

export type LockedReminder = { id: string; bookingId: string; attempts: number };

/** Takes one pending reminder and locks it; null if it is done or another worker has it. */
export async function lockBookingReminder(tx: Tx, id: string): Promise<LockedReminder | null> {
  const [row] = await tx
    .select({
      id: bookingReminders.id,
      bookingId: bookingReminders.bookingId,
      attempts: bookingReminders.attempts,
    })
    .from(bookingReminders)
    .where(and(eq(bookingReminders.id, id), eq(bookingReminders.status, "pending")))
    .for("update", { skipLocked: true });
  return row ?? null;
}

export async function markReminderSent(tx: Tx, id: string, how: string, now: Date) {
  await tx
    .update(bookingReminders)
    .set({ status: "sent", detail: how, sentAt: now })
    .where(eq(bookingReminders.id, id));
}

/** Not sent, on purpose: the booking was cancelled, has started, or is gone. */
export async function markReminderSkipped(tx: Tx, id: string, reason: string) {
  await tx
    .update(bookingReminders)
    .set({ status: "skipped", detail: reason })
    .where(eq(bookingReminders.id, id));
}

/** A send failed: try again at `retryAt`, or give up for good when it is null. */
export async function markReminderFailed(
  tx: Tx,
  id: string,
  input: { error: string; retryAt: Date | null },
) {
  await tx
    .update(bookingReminders)
    .set({
      status: input.retryAt ? "pending" : "failed",
      attempts: sql`${bookingReminders.attempts} + 1`,
      nextAttemptAt: input.retryAt ?? sql`${bookingReminders.nextAttemptAt}`,
      detail: input.error.slice(0, 500),
    })
    .where(eq(bookingReminders.id, id));
}

export type ReminderFacts = {
  status: (typeof bookings.$inferSelect)["status"];
  startsAt: Date;
  serviceName: string | null;
  businessName: string;
  timeZone: string;
  defaultLanguage: string;
  customerWaId: string;
  /** When the customer last wrote to the business, which decides if a plain message is allowed. */
  lastInboundAt: Date | null;
  connection: { waPhoneNumberId: string; accessTokenEncrypted: string | null };
};

/** What a reminder needs to say and where to send it, or null if the booking no longer exists. */
export async function loadReminderFacts(tx: Tx, bookingId: string): Promise<ReminderFacts | null> {
  const [row] = await tx
    .select({
      status: bookings.status,
      startsAt: bookings.startsAt,
      serviceName: knowledgeItems.name,
      businessName: clients.name,
      timeZone: clients.timezone,
      defaultLanguage: clients.defaultLanguage,
      customerId: bookings.customerId,
      customerWaId: customers.waId,
      conversationId: bookings.conversationId,
      clientId: bookings.clientId,
    })
    .from(bookings)
    .innerJoin(clients, eq(clients.id, bookings.clientId))
    .innerJoin(customers, eq(customers.id, bookings.customerId))
    .leftJoin(knowledgeItems, eq(knowledgeItems.id, bookings.serviceId))
    .where(eq(bookings.id, bookingId));
  if (!row) return null;

  // Send from the number the booking was made on, or the business's first number.
  const [phone] = await tx
    .select({
      waPhoneNumberId: phoneNumbers.waPhoneNumberId,
      accessTokenEncrypted: phoneNumbers.accessTokenEncrypted,
    })
    .from(phoneNumbers)
    .leftJoin(conversations, eq(conversations.phoneNumberId, phoneNumbers.id))
    .where(
      row.conversationId
        ? eq(conversations.id, row.conversationId)
        : eq(phoneNumbers.clientId, row.clientId),
    )
    .orderBy(phoneNumbers.createdAt)
    .limit(1);
  if (!phone) return null;

  const [last] = await tx
    .select({ at: sql<Date | null>`max(${conversations.lastInboundAt})` })
    .from(conversations)
    .where(eq(conversations.customerId, row.customerId));

  return {
    status: row.status,
    startsAt: row.startsAt,
    serviceName: row.serviceName,
    businessName: row.businessName,
    timeZone: row.timeZone,
    defaultLanguage: row.defaultLanguage,
    customerWaId: row.customerWaId,
    lastInboundAt: last?.at ? new Date(last.at) : null,
    connection: phone,
  };
}
