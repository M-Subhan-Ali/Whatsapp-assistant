import { formatMoney } from "@app/core";
import {
  allowedNext,
  type OrderCursor,
  type OrderFilter,
  type OrderList,
  type OrderRow,
  type OrderStatus,
} from "@app/db";
import { html } from "hono/html";
import { ago, customerLabel, shorten } from "./format.ts";

export const FILTERS: { value: OrderFilter; label: string }[] = [
  { value: "active", label: "Active" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
  { value: "all", label: "All" },
];

const STATUS_LABEL: Record<OrderStatus, string> = {
  new: "New",
  preparing: "Preparing",
  ready: "Ready",
  completed: "Completed",
  cancelled: "Cancelled",
};

/** The button that moves an order to each stage. */
const ACTION_LABEL: Record<OrderStatus, string> = {
  new: "Reopen",
  preparing: "Start preparing",
  ready: "Mark ready",
  completed: "Mark completed",
  cancelled: "Cancel order",
};

/** Messages shown after a change. Only these fixed texts can appear, never anything from the URL. */
export const NOTICES = {
  ok: { kind: "ok", text: "Order updated." },
  stale: {
    kind: "error",
    text: "Someone else already changed that order. The list below is up to date.",
  },
  not_allowed: { kind: "error", text: "That change is not allowed." },
  not_found: { kind: "error", text: "That order could not be found." },
} as const;

export type NoticeCode = keyof typeof NOTICES;
export const isNoticeCode = (v: unknown): v is NoticeCode =>
  typeof v === "string" && Object.hasOwn(NOTICES, v);

export const isFilter = (v: unknown): v is OrderFilter => FILTERS.some((f) => f.value === v);

const STATUSES = Object.keys(STATUS_LABEL);
export const isOrderStatus = (v: unknown): v is OrderStatus =>
  typeof v === "string" && STATUSES.includes(v);

const CURSOR = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)_([0-9a-f-]{36})$/;

export const encodeCursor = (c: OrderCursor) => `${c.createdAt.toISOString()}_${c.id}`;

/** Reads a cursor from the URL. Anything that does not look exactly right is ignored. */
export function decodeCursor(value: string | undefined): OrderCursor | undefined {
  const m = value ? CURSOR.exec(value) : null;
  if (!m) return undefined;
  const createdAt = new Date(m[1]!);
  return Number.isNaN(createdAt.getTime()) ? undefined : { createdAt, id: m[2]! };
}

const shortId = (id: string) => id.slice(0, 4).toUpperCase();

function actions(order: OrderRow, filter: OrderFilter) {
  const next = allowedNext(order.status);
  if (next.length === 0) return "";

  const form = (to: OrderStatus, label: string, css = "") =>
    html`<form class="inline" method="post" action="/owner/orders/${order.id}/status">
      <input type="hidden" name="from" value="${order.status}" />
      <input type="hidden" name="to" value="${to}" />
      <input type="hidden" name="filter" value="${filter}" />
      <button type="submit" class="${css}">${label}</button>
    </form>`;

  const forward = next.filter((s) => s !== "cancelled");
  const cancellable = next.includes("cancelled");
  return html`<div class="actions">
    ${forward.map((s) => form(s, ACTION_LABEL[s]))}
    ${
      cancellable
        ? html`<details class="danger">
            <summary>Cancel order…</summary>
            <p class="muted small">This cannot be undone.</p>
            ${form("cancelled", "Yes, cancel this order", "bad")}
          </details>`
        : ""
    }
  </div>`;
}

function card(order: OrderRow, filter: OrderFilter, now: Date) {
  return html`<article class="card order">
    <div class="order-head">
      <div>
        <strong>${customerLabel(order.customerName, order.customerWaId)}</strong>
        <span class="badge status-${order.status}">${STATUS_LABEL[order.status]}</span>
        <div class="muted small">Order #${shortId(order.id)} · ${ago(order.createdAt, now)}</div>
      </div>
      <div class="amount">${formatMoney(order.totalMinor, order.currency)}</div>
    </div>
    ${
      order.items.length
        ? html`<ul class="lines">
            ${order.items.map((i) => html`<li>${i.quantity} × ${i.name}</li>`)}
          </ul>`
        : html`<p class="muted">(no items recorded)</p>`
    }
    ${order.notes ? html`<p class="muted">Note: ${shorten(order.notes, 200)}</p>` : ""}
    ${actions(order, filter)}
  </article>`;
}

export type OrdersPage = {
  list: OrderList;
  counts: Record<OrderFilter, number>;
  filter: OrderFilter;
  now: Date;
  notice?: NoticeCode;
};

/** The Orders screen: tabs, a list of orders, and the buttons that move each one along. */
export function ordersBody(p: OrdersPage) {
  const notice = p.notice ? NOTICES[p.notice] : null;
  const emptyText: Record<OrderFilter, string> = {
    active: "No active orders. New orders appear here as customers confirm them.",
    completed: "No completed orders yet.",
    cancelled: "No cancelled orders.",
    all: "No orders yet.",
  };

  return html`<h1>Orders</h1>
    ${
      notice
        ? html`<p class="${notice.kind === "ok" ? "notice" : "error"}" role="status">
            ${notice.text}
          </p>`
        : ""
    }
    <nav class="tabs" aria-label="Order filter">
      ${FILTERS.map(
        (f) =>
          html`<a
            href="/owner/orders?filter=${f.value}"
            ${f.value === p.filter ? html`aria-current="page"` : ""}
            >${f.label} <span class="muted">(${p.counts[f.value]})</span></a
          >`,
      )}
    </nav>
    ${
      p.list.orders.length === 0
        ? html`<p class="card muted">${emptyText[p.filter]}</p>`
        : p.list.orders.map((o) => card(o, p.filter, p.now))
    }
    ${
      p.list.next
        ? html`<p>
            <a href="/owner/orders?filter=${p.filter}&before=${encodeCursor(p.list.next)}"
              >Older orders →</a
            >
          </p>`
        : ""
    }`;
}
