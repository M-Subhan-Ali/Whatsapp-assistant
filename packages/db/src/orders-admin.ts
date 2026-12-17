import { and, asc, count, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { customers, orderItems, orders } from "./schema.ts";

/**
 * The owner's view of orders: listing them and moving them through their stages. Everything
 * runs inside withTenant, so a business only ever touches its own orders.
 */

export type OrderStatus = "new" | "preparing" | "ready" | "completed" | "cancelled";

/**
 * Where an order may go next. It moves forward one step at a time, and can be cancelled until it
 * is completed. Completed and cancelled orders are final, so a stray click cannot undo a sale.
 */
export const ORDER_NEXT: Record<OrderStatus, OrderStatus[]> = {
  new: ["preparing", "cancelled"],
  preparing: ["ready", "cancelled"],
  ready: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

export const allowedNext = (status: OrderStatus): OrderStatus[] => ORDER_NEXT[status];

export type OrderFilter = "active" | "completed" | "cancelled" | "all";

const FILTER_STATUSES: Record<Exclude<OrderFilter, "all">, OrderStatus[]> = {
  active: ["new", "preparing", "ready"],
  completed: ["completed"],
  cancelled: ["cancelled"],
};

export type OrderRow = {
  id: string;
  status: OrderStatus;
  totalMinor: number;
  currency: string;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
  conversationId: string | null;
  customerName: string | null;
  customerWaId: string;
  items: { name: string; quantity: number; unitPriceMinor: number }[];
};

/** Where the next page of older orders starts. */
export type OrderCursor = { createdAt: Date; id: string };

export type OrderList = { orders: OrderRow[]; next: OrderCursor | null };

const PAGE = 50;
/** Orders still being worked on are shown all together, oldest first. */
const ACTIVE_MAX = 100;

export async function listOrders(
  tx: Tx,
  opts: { filter: OrderFilter; before?: OrderCursor; pageSize?: number },
): Promise<OrderList> {
  const active = opts.filter === "active";
  const pageSize = active ? ACTIVE_MAX : (opts.pageSize ?? PAGE);

  const conditions = [];
  if (opts.filter !== "all") conditions.push(inArray(orders.status, FILTER_STATUSES[opts.filter]));
  if (opts.before && !active) {
    conditions.push(
      or(
        lt(orders.createdAt, opts.before.createdAt),
        and(eq(orders.createdAt, opts.before.createdAt), lt(orders.id, opts.before.id)),
      ),
    );
  }

  const rows = await tx
    .select({
      id: orders.id,
      status: orders.status,
      totalMinor: orders.totalMinor,
      currency: orders.currency,
      notes: orders.notes,
      createdAt: orders.createdAt,
      updatedAt: orders.updatedAt,
      conversationId: orders.conversationId,
      customerName: customers.name,
      customerWaId: customers.waId,
    })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(conditions.length ? and(...conditions) : undefined)
    // Work still to do: longest-waiting first. History: newest first.
    .orderBy(
      ...(active
        ? [asc(orders.createdAt), asc(orders.id)]
        : [desc(orders.createdAt), desc(orders.id)]),
    )
    .limit(pageSize + 1);

  const page = rows.slice(0, pageSize);
  const lines = page.length
    ? await tx
        .select({
          orderId: orderItems.orderId,
          name: orderItems.name,
          quantity: orderItems.quantity,
          unitPriceMinor: orderItems.unitPriceMinor,
        })
        .from(orderItems)
        .where(
          inArray(
            orderItems.orderId,
            page.map((o) => o.id),
          ),
        )
    : [];
  const byOrder = new Map<string, OrderRow["items"]>();
  for (const l of lines) {
    const list = byOrder.get(l.orderId) ?? [];
    list.push({ name: l.name, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor });
    byOrder.set(l.orderId, list);
  }

  const last = page.at(-1);
  return {
    orders: page.map((o) => ({ ...o, items: byOrder.get(o.id) ?? [] })),
    next:
      !active && rows.length > pageSize && last ? { createdAt: last.createdAt, id: last.id } : null,
  };
}

/** How many orders each tab would show, for the tab labels. */
export async function countOrders(tx: Tx): Promise<Record<OrderFilter, number>> {
  const rows = await tx
    .select({ status: orders.status, n: count() })
    .from(orders)
    .groupBy(orders.status);
  const by = new Map(rows.map((r) => [r.status, r.n]));
  const sum = (statuses: OrderStatus[]) => statuses.reduce((n, s) => n + (by.get(s) ?? 0), 0);
  return {
    active: sum(FILTER_STATUSES.active),
    completed: sum(FILTER_STATUSES.completed),
    cancelled: sum(FILTER_STATUSES.cancelled),
    all: sum(["new", "preparing", "ready", "completed", "cancelled"]),
  };
}

export type StatusChange =
  { ok: true } | { ok: false; reason: "not_found" | "stale" | "not_allowed" };

/**
 * Moves an order to its next stage. `from` is the stage the person was looking at when they
 * clicked: if someone else changed the order in the meantime, nothing happens and the caller is
 * told it was "stale", so two people clicking at once cannot skip a stage or undo each other.
 * One conditional update, so the check and the change cannot be split by a competing request.
 */
export async function changeOrderStatus(
  tx: Tx,
  orderId: string,
  change: { from: OrderStatus; to: OrderStatus },
): Promise<StatusChange> {
  if (!ORDER_NEXT[change.from]?.includes(change.to)) return { ok: false, reason: "not_allowed" };

  const updated = await tx
    .update(orders)
    .set({ status: change.to, updatedAt: sql`now()` })
    .where(and(eq(orders.id, orderId), eq(orders.status, change.from)))
    .returning({ id: orders.id });
  if (updated.length > 0) return { ok: true };

  const [exists] = await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId));
  return { ok: false, reason: exists ? "stale" : "not_found" };
}
