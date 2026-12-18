import { and, desc, eq, lte, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import type { Tx } from "./tenant.ts";
import {
  conversations,
  customers,
  handoffs,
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

export type OwnerNotificationKind = "new_order" | "handoff";

/** After this many failed sends the alert is given up on, so one dead number cannot loop forever. */
export const MAX_NOTIFICATION_ATTEMPTS = 5;

/** Records that the owner must be told. Safe to call twice for the same thing. Call inside withTenant. */
export async function queueOwnerNotification(
  tx: Tx,
  input: { clientId: string; kind: OwnerNotificationKind; refId: string },
): Promise<void> {
  await tx
    .insert(ownerNotifications)
    .values(input)
    .onConflictDoNothing({ target: [ownerNotifications.kind, ownerNotifications.refId] });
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
    };

/** What the alert for an order or handoff should say. Null if it no longer exists. */
export async function loadAlertFacts(
  tx: Tx,
  kind: OwnerNotificationKind,
  refId: string,
): Promise<AlertFacts | null> {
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
