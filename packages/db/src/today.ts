import { and, asc, count, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { bookings, conversations, customers, handoffs, orderItems, orders } from "./schema.ts";
import { endOfLocalDay, startOfLocalDay } from "./local-day.ts";

/**
 * What the owner needs on the first screen of the day. Everything here runs inside withTenant,
 * so it only ever sees the signed-in owner's own business.
 */

export type CustomerRef = { customerName: string | null; customerWaId: string };

export type TodayOrder = CustomerRef & {
  id: string;
  conversationId: string | null;
  totalMinor: number;
  currency: string;
  /** e.g. "2 x Chicken Biryani, 1 x Naan" */
  items: string;
  createdAt: Date;
};

export type TodayBooking = CustomerRef & {
  id: string;
  startsAt: Date;
  endsAt: Date;
  status: "pending" | "confirmed" | "cancelled" | "done";
  notes: string | null;
};

export type TodayHandoff = CustomerRef & {
  id: string;
  conversationId: string;
  reason: string;
  note: string | null;
  createdAt: Date;
};

export type WaitingChat = CustomerRef & {
  conversationId: string;
  /** What the customer said last. */
  lastMessage: string | null;
  waitingSince: Date;
  state: string;
};

export type TodaySummary = {
  newOrders: TodayOrder[];
  newOrderCount: number;
  ordersToday: number;
  /** Total of today's orders that were not cancelled, in minor units. */
  salesTodayMinor: number;
  bookingsToday: TodayBooking[];
  openHandoffs: TodayHandoff[];
  openHandoffCount: number;
  waitingChats: WaitingChat[];
  waitingChatCount: number;
};

/** How long a customer's last message may go unanswered before the chat counts as waiting. */
export const WAITING_AFTER_MS = 2 * 60_000;

const MAX_WAITING = 200;

export async function getTodaySummary(
  tx: Tx,
  opts: { timeZone: string; now: Date; limit?: number; waitingAfterMs?: number },
): Promise<TodaySummary> {
  const limit = opts.limit ?? 10;
  const dayStart = startOfLocalDay(opts.now, opts.timeZone);

  // ---- orders that need attention, newest first
  const orderRows = await tx
    .select({
      id: orders.id,
      conversationId: orders.conversationId,
      totalMinor: orders.totalMinor,
      currency: orders.currency,
      createdAt: orders.createdAt,
      customerName: customers.name,
      customerWaId: customers.waId,
    })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(eq(orders.status, "new"))
    .orderBy(desc(orders.createdAt))
    .limit(limit);
  const [{ n: newOrderCount } = { n: 0 }] = await tx
    .select({ n: count() })
    .from(orders)
    .where(eq(orders.status, "new"));

  const lines = orderRows.length
    ? await tx
        .select({
          orderId: orderItems.orderId,
          name: orderItems.name,
          quantity: orderItems.quantity,
        })
        .from(orderItems)
        .where(
          inArray(
            orderItems.orderId,
            orderRows.map((o) => o.id),
          ),
        )
    : [];
  const itemsByOrder = new Map<string, string[]>();
  for (const l of lines) {
    const list = itemsByOrder.get(l.orderId) ?? [];
    list.push(`${l.quantity} x ${l.name}`);
    itemsByOrder.set(l.orderId, list);
  }

  // ---- today's takings
  const [today] = await tx
    .select({
      n: count(),
      total: sql<string | null>`sum(${orders.totalMinor})`,
    })
    .from(orders)
    .where(and(sql`${orders.createdAt} >= ${dayStart}`, ne(orders.status, "cancelled")));

  // ---- today's bookings
  const bookingRows = await tx
    .select({
      id: bookings.id,
      startsAt: bookings.startsAt,
      endsAt: bookings.endsAt,
      status: bookings.status,
      notes: bookings.notes,
      customerName: customers.name,
      customerWaId: customers.waId,
    })
    .from(bookings)
    .innerJoin(customers, eq(customers.id, bookings.customerId))
    .where(
      and(
        sql`${bookings.startsAt} >= ${dayStart}`,
        sql`${bookings.startsAt} < ${endOfLocalDay(opts.now, opts.timeZone)}`,
        inArray(bookings.status, ["pending", "confirmed"]),
      ),
    )
    .orderBy(asc(bookings.startsAt));

  // ---- handoffs nobody has dealt with, oldest (most overdue) first
  const handoffRows = await tx
    .select({
      id: handoffs.id,
      conversationId: handoffs.conversationId,
      reason: handoffs.reason,
      note: handoffs.note,
      createdAt: handoffs.createdAt,
      customerName: customers.name,
      customerWaId: customers.waId,
    })
    .from(handoffs)
    .innerJoin(conversations, eq(conversations.id, handoffs.conversationId))
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .where(eq(handoffs.status, "open"))
    .orderBy(asc(handoffs.createdAt))
    .limit(limit);
  const [{ n: openHandoffCount } = { n: 0 }] = await tx
    .select({ n: count() })
    .from(handoffs)
    .where(eq(handoffs.status, "open"));

  // ---- chats where the customer spoke last and nobody has answered
  const waiting = await getWaitingChats(tx, opts.now, opts.waitingAfterMs ?? WAITING_AFTER_MS);

  return {
    newOrders: orderRows.map((o) => ({
      ...o,
      items: (itemsByOrder.get(o.id) ?? []).join(", "),
    })),
    newOrderCount,
    ordersToday: today?.n ?? 0,
    salesTodayMinor: Number(today?.total ?? 0),
    bookingsToday: bookingRows,
    openHandoffs: handoffRows,
    openHandoffCount,
    waitingChats: waiting.slice(0, limit),
    waitingChatCount: waiting.length,
  };
}

/**
 * Chats where the customer's last message has gone unanswered for a while. A "we will reply
 * soon" notice does not count as an answer, so a chat stuck behind an AI outage shows up here.
 * Oldest first, so the longest wait is at the top.
 */
export async function getWaitingChats(
  tx: Tx,
  now: Date,
  waitingAfterMs: number,
): Promise<WaitingChat[]> {
  const cutoff = new Date(now.getTime() - waitingAfterMs);
  const rows = await tx.execute<{
    conversation_id: string;
    body: string | null;
    transcript: string | null;
    created_at: string | Date;
    state: string;
    name: string | null;
    wa_id: string;
  }>(sql`
    select last.conversation_id, last.body, last.transcript, last.created_at,
           c.state, cu.name, cu.wa_id
    from (
      select distinct on (m.conversation_id)
             m.conversation_id, m.direction, m.body, m.transcript, m.created_at
      from messages m
      where m.type <> 'notice'
      order by m.conversation_id, m.created_at desc
    ) last
    join conversations c on c.id = last.conversation_id
    join customers cu on cu.id = c.customer_id
    where last.direction = 'inbound' and last.created_at < ${cutoff.toISOString()}::timestamptz
    order by last.created_at asc
    limit ${MAX_WAITING}
  `);
  return rows.map((r) => ({
    conversationId: r.conversation_id,
    lastMessage: r.body || (r.transcript ? `[voice note] ${r.transcript}` : null),
    waitingSince: new Date(r.created_at),
    state: r.state,
    customerName: r.name,
    customerWaId: r.wa_id,
  }));
}
