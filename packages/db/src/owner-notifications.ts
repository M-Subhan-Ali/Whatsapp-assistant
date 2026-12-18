import { createHash } from "node:crypto";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { withTenant, type Tx } from "./tenant.ts";
import { getTodaySummary } from "./today.ts";
import { endOfLocalDay as endOfDay, startOfLocalDay } from "./local-day.ts";
import {
  clients,
  conversations,
  customers,
  handoffs,
  messages,
  orderItems,
  orders,
  ownerNotifications,
  phoneNumbers,
} from "./schema.ts";

/**
 * Telling the owner on WhatsApp about a new order or a chat that needs them.
 *
 * The order or handoff code adds a row here in its own transaction (queueOwnerNotification);
 * the worker later finds due rows, sends them and records the outcome. A row can only exist once
 * per order or handoff, so a retried job never alerts twice.
 */

export type OwnerNotificationKind = "new_order" | "handoff" | "daily_summary";

/** After this many failed sends the alert is given up on, so one dead number cannot loop forever. */
export const MAX_NOTIFICATION_ATTEMPTS = 5;

/**
 * Records that the owner must be told. Safe to call twice for the same thing: the second call
 * adds nothing and returns false. Call inside withTenant.
 */
export async function queueOwnerNotification(
  tx: Tx,
  input: { clientId: string; kind: OwnerNotificationKind; refId: string },
): Promise<boolean> {
  const added = await tx
    .insert(ownerNotifications)
    .values(input)
    .onConflictDoNothing({ target: [ownerNotifications.kind, ownerNotifications.refId] })
    .returning({ id: ownerNotifications.id });
  return added.length > 0;
}

/** The business's local hour at which the daily summary goes out (9 pm), until it is a setting. */
export const DAILY_SUMMARY_HOUR = 21;

/**
 * A stable id for "this business's summary for this local day" (like 2026-12-10), so queueing
 * it twice is caught by the same unique key as every other alert.
 */
export function dailySummaryRef(clientId: string, localDay: string): string {
  const h = createHash("md5").update(`daily_summary:${clientId}:${localDay}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Queues today's summary for every active business that has the daily summary switched on and
 * whose local time has reached DAILY_SUMMARY_HOUR. Run it on a timer: each business gets one
 * summary per local day, however often this is called, and one that was down at 9 pm still gets
 * it later the same day. Returns how many were queued. This looks across businesses, so it
 * uses the plain database to find them and withTenant to write each one's row.
 */
export async function queueDueDailySummaries(
  db: Db,
  opts: { now: Date; hour?: number },
): Promise<number> {
  const due = await db
    .select({
      id: clients.id,
      day: sql<string>`to_char(${opts.now.toISOString()}::timestamptz at time zone ${clients.timezone}, 'YYYY-MM-DD')`,
    })
    .from(clients)
    .where(
      and(
        eq(clients.status, "active"),
        sql`${clients.settings} #>> '{alerts,dailySummary}' = 'true'`,
        sql`extract(hour from ${opts.now.toISOString()}::timestamptz at time zone ${clients.timezone}) >= ${opts.hour ?? DAILY_SUMMARY_HOUR}`,
      ),
    );
  let queued = 0;
  for (const c of due) {
    const added = await withTenant(db, c.id, (tx) =>
      queueOwnerNotification(tx, {
        clientId: c.id,
        kind: "daily_summary",
        refId: dailySummaryRef(c.id, c.day),
      }),
    );
    if (added) queued += 1;
  }
  return queued;
}

export type DueNotification = { id: string; clientId: string };

/**
 * Alerts that are ready to send, oldest first, across all businesses. This is system work (the
 * worker does not yet know which business to act as), so it uses the plain database. Each one is
 * then handled inside withTenant for its own business.
 */
export async function listDueOwnerNotifications(
  db: Db,
  opts: { now: Date; limit?: number },
): Promise<DueNotification[]> {
  return db
    .select({ id: ownerNotifications.id, clientId: ownerNotifications.clientId })
    .from(ownerNotifications)
    .where(
      and(
        eq(ownerNotifications.status, "pending"),
        lte(ownerNotifications.nextAttemptAt, opts.now),
      ),
    )
    .orderBy(ownerNotifications.createdAt)
    .limit(opts.limit ?? 20);
}

export type LockedNotification = {
  id: string;
  kind: OwnerNotificationKind;
  refId: string;
  attempts: number;
  createdAt: Date;
};

/**
 * Takes one pending alert and locks it until the transaction ends. Returns null if it was
 * already sent, or another worker has it right now, so two workers never send the same alert.
 */
export async function lockOwnerNotification(
  tx: Tx,
  id: string,
): Promise<LockedNotification | null> {
  const [row] = await tx
    .select({
      id: ownerNotifications.id,
      kind: ownerNotifications.kind,
      refId: ownerNotifications.refId,
      attempts: ownerNotifications.attempts,
      createdAt: ownerNotifications.createdAt,
    })
    .from(ownerNotifications)
    .where(and(eq(ownerNotifications.id, id), eq(ownerNotifications.status, "pending")))
    .for("update", { skipLocked: true });
  return row ? { ...row, kind: row.kind as OwnerNotificationKind } : null;
}

export async function markNotificationSent(tx: Tx, id: string, how: string, now: Date) {
  await tx
    .update(ownerNotifications)
    .set({ status: "sent", detail: how, sentAt: now })
    .where(eq(ownerNotifications.id, id));
}

/** Not sent, on purpose: the owner turned it off, has no number, or the order is gone. */
export async function markNotificationSkipped(tx: Tx, id: string, reason: string) {
  await tx
    .update(ownerNotifications)
    .set({ status: "skipped", detail: reason })
    .where(eq(ownerNotifications.id, id));
}

/** A send failed. Tries again later, or gives up for good when `final`. */
export async function markNotificationFailed(
  tx: Tx,
  id: string,
  input: { error: string; retryAt: Date | null },
) {
  await tx
    .update(ownerNotifications)
    .set({
      status: input.retryAt ? "pending" : "failed",
      attempts: sql`${ownerNotifications.attempts} + 1`,
      nextAttemptAt: input.retryAt ?? sql`${ownerNotifications.nextAttemptAt}`,
      detail: input.error.slice(0, 500),
    })
    .where(eq(ownerNotifications.id, id));
}

/** Which business number to send from, and the token for it. */
export type AlertConnection = {
  waPhoneNumberId: string;
  accessTokenEncrypted: string | null;
};

export type AlertFacts =
  | {
      kind: "new_order";
      customerName: string | null;
      customerWaId: string;
      itemCount: number;
      totalMinor: number;
      currency: string;
      connection: AlertConnection;
    }
  | {
      kind: "handoff";
      customerName: string | null;
      customerWaId: string;
      reason: string;
      connection: AlertConnection;
    }
  | {
      kind: "daily_summary";
      ordersToday: number;
      salesTodayMinor: number;
      chatsToday: number;
      /** Chats still waiting for a person right now. */
      needPerson: number;
      currency: string;
      connection: AlertConnection;
    };

/** What a daily summary needs to know about the business: its day and currency. */
export type SummaryContext = { timeZone: string; currency: string; day: Date };

/** What the alert for an order or handoff should say. Null if it no longer exists. */
export async function loadAlertFacts(
  tx: Tx,
  kind: OwnerNotificationKind,
  refId: string,
  summary?: SummaryContext,
): Promise<AlertFacts | null> {
  if (kind === "daily_summary") {
    if (!summary) throw new Error("a daily summary needs the business's day");
    // Any of the business's numbers will do to send from.
    const [phone] = await tx
      .select({
        waPhoneNumberId: phoneNumbers.waPhoneNumberId,
        accessTokenEncrypted: phoneNumbers.accessTokenEncrypted,
      })
      .from(phoneNumbers)
      .orderBy(phoneNumbers.createdAt)
      .limit(1);
    if (!phone) return null;
    const today = await getTodaySummary(tx, { timeZone: summary.timeZone, now: summary.day });
    const [chats] = await tx
      .select({ count: sql<string>`count(distinct ${messages.conversationId})` })
      .from(messages)
      .where(
        and(
          eq(messages.direction, "inbound"),
          sql`${messages.createdAt} >= ${startOfLocalDay(summary.day, summary.timeZone)}`,
          sql`${messages.createdAt} < ${endOfDay(summary.day, summary.timeZone)}`,
        ),
      );
    return {
      kind,
      ordersToday: today.ordersToday,
      salesTodayMinor: today.salesTodayMinor,
      chatsToday: Number(chats?.count ?? 0),
      needPerson: today.openHandoffCount,
      currency: summary.currency,
      connection: phone,
    };
  }

  if (kind === "new_order") {
    const [row] = await tx
      .select({
        customerName: customers.name,
        customerWaId: customers.waId,
        totalMinor: orders.totalMinor,
        currency: orders.currency,
        waPhoneNumberId: phoneNumbers.waPhoneNumberId,
        accessTokenEncrypted: phoneNumbers.accessTokenEncrypted,
      })
      .from(orders)
      .innerJoin(customers, eq(customers.id, orders.customerId))
      .innerJoin(conversations, eq(conversations.id, orders.conversationId))
      .innerJoin(phoneNumbers, eq(phoneNumbers.id, conversations.phoneNumberId))
      .where(eq(orders.id, refId));
    if (!row) return null;
    const [items] = await tx
      .select({ count: sql<string>`coalesce(sum(${orderItems.quantity}), 0)` })
      .from(orderItems)
      .where(eq(orderItems.orderId, refId));
    return {
      kind,
      customerName: row.customerName,
      customerWaId: row.customerWaId,
      itemCount: Number(items?.count ?? 0),
      totalMinor: row.totalMinor,
      currency: row.currency,
      connection: {
        waPhoneNumberId: row.waPhoneNumberId,
        accessTokenEncrypted: row.accessTokenEncrypted,
      },
    };
  }

  const [row] = await tx
    .select({
      customerName: customers.name,
      customerWaId: customers.waId,
      reason: handoffs.reason,
      waPhoneNumberId: phoneNumbers.waPhoneNumberId,
      accessTokenEncrypted: phoneNumbers.accessTokenEncrypted,
    })
    .from(handoffs)
    .innerJoin(conversations, eq(conversations.id, handoffs.conversationId))
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .innerJoin(phoneNumbers, eq(phoneNumbers.id, conversations.phoneNumberId))
    .where(eq(handoffs.id, refId));
  if (!row) return null;
  return {
    kind,
    customerName: row.customerName,
    customerWaId: row.customerWaId,
    reason: row.reason,
    connection: {
      waPhoneNumberId: row.waPhoneNumberId,
      accessTokenEncrypted: row.accessTokenEncrypted,
    },
  };
}

/**
 * When the owner last messaged the business number, if they ever did. The owner is just
 * another WhatsApp number, so their messages arrive as a chat like any customer's; that chat's
 * last inbound time is what decides whether a plain message is still allowed.
 */
export async function ownerLastInboundAt(tx: Tx, ownerWaId: string): Promise<Date | null> {
  const [row] = await tx
    .select({ at: conversations.lastInboundAt })
    .from(conversations)
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .where(eq(customers.waId, ownerWaId))
    .orderBy(desc(conversations.lastInboundAt))
    .limit(1);
  return row?.at ?? null;
}
