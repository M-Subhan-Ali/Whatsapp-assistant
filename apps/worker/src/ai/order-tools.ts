import { tool } from "ai";
import { z } from "zod";
import { formatMoney, isExplicitYes } from "@app/core";
import type { PresentationHolder } from "./presentation.ts";
import {
  confirmOrder,
  getOrderSummary,
  InvalidTransitionError,
  OrderDraftError,
  requestConfirmation,
  searchMenu,
  updateOrderDraft,
  withTenant,
  type Db,
  type OrderSummary,
} from "@app/db";

export type OrderToolsContext = {
  db: Db;
  clientId: string;
  conversationId: string;
  currency: string;
  /** Set when orders must not be taken right now (closed). Computed once per turn. */
  closedMessage?: string | null;
  /** Where tools record that the reply should carry buttons or a list. */
  presentation?: PresentationHolder;
};

/** Money shown to the model comes from here, so the reply can quote it without doing any maths. */
function present(summary: OrderSummary, currency: string) {
  return {
    state: summary.state,
    items: summary.items.map((i) => ({
      name: i.name,
      qty: i.qty,
      unitPrice: formatMoney(i.unitPriceMinor, currency),
      lineTotal: formatMoney(i.lineTotalMinor, currency),
    })),
    total: formatMoney(summary.totalMinor, currency),
  };
}

/** Failures the model can fix (unknown item, bad quantity) become messages; real faults still throw. */
async function guarded<T extends object>(fn: () => Promise<T>) {
  try {
    return { ok: true as const, ...(await fn()) };
  } catch (error) {
    if (error instanceof OrderDraftError || error instanceof InvalidTransitionError) {
      return { ok: false as const, error: error.message };
    }
    throw error;
  }
}

export function createOrderTools(ctx: OrderToolsContext) {
  const inTenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
    withTenant(ctx.db, ctx.clientId, fn);

  /** Like guarded, but refuses outright while the business is closed and not taking orders. */
  const whenOpen = <T extends object>(fn: () => Promise<T>) =>
    guarded(async () => {
      if (ctx.closedMessage) throw new OrderDraftError(ctx.closedMessage);
      return fn();
    });

  return {
    search_menu: tool({
      description:
        "Search the menu for items matching what the customer said (name, nickname or description). Use an empty query to list the whole menu. Always search before adding an item, and use the itemId from the results.",
      inputSchema: z.object({
        query: z
          .string()
          .max(100)
          .describe("Words the customer used, e.g. 'biryani' or 'cold drink'"),
      }),
      execute: ({ query }) =>
        guarded(async () => {
          const matches = await inTenant((tx) => searchMenu(tx, query, 10));
          return {
            results: matches.map((m) => ({
              itemId: m.itemId,
              name: m.name,
              price: m.priceMinor == null ? null : formatMoney(m.priceMinor, ctx.currency),
              description: m.description,
            })),
          };
        }),
    }),

    show_menu: tool({
      description:
        "Show the customer a tappable list of menu items (with prices), instead of typing the menu out. Use it when they ask to see the menu or a category such as 'biryani' or 'drinks'. Your text reply becomes the one short line above the list: do not repeat the items in it. If fewer than 2 items match, no list is shown and you should answer in text.",
      inputSchema: z.object({
        query: z.string().max(100).describe("What to show; empty for the whole menu"),
      }),
      execute: ({ query }) =>
        guarded(async () => {
          const matches = await inTenant((tx) => searchMenu(tx, query, 10));
          const listed = matches.length >= 2;
          if (listed) ctx.presentation?.set({ kind: "menu", items: matches });
          return {
            listShown: listed,
            results: matches.map((m) => ({
              name: m.name,
              price: m.priceMinor == null ? null : formatMoney(m.priceMinor, ctx.currency),
            })),
          };
        }),
    }),

    update_order_draft: tool({
      description:
        "Add, change or remove items in the customer's order. Prices come from the menu automatically. Returns the updated order with the total. Quote the total from this result, never calculate it yourself.",
      inputSchema: z.object({
        changes: z
          .array(
            z.discriminatedUnion("action", [
              z.object({
                action: z.literal("add"),
                itemId: z.string().uuid(),
                qty: z.number().int().min(1).max(50),
              }),
              z.object({
                action: z.literal("set_qty"),
                itemId: z.string().uuid(),
                qty: z.number().int().min(1).max(50),
              }),
              z.object({ action: z.literal("remove"), itemId: z.string().uuid() }),
            ]),
          )
          .min(1)
          .max(10),
      }),
      execute: ({ changes }) =>
        whenOpen(async () => ({
          order: present(
            await inTenant((tx) => updateOrderDraft(tx, ctx.conversationId, changes)),
            ctx.currency,
          ),
        })),
    }),

    get_order_summary: tool({
      description:
        "Get the current order: items, line totals and the total. Use it before showing the customer a summary to confirm.",
      inputSchema: z.object({}),
      execute: () =>
        guarded(async () => ({
          order: present(
            await inTenant((tx) => getOrderSummary(tx, ctx.conversationId)),
            ctx.currency,
          ),
        })),
    }),

    request_confirmation: tool({
      description:
        "Call this when you show the customer the final order summary and ask them to confirm. It marks the order as waiting for their yes, and your reply is sent with Confirm / Change / Cancel buttons, so do not ask them to type yes. Include the items and the total from the result in your message.",
      inputSchema: z.object({}),
      execute: () =>
        whenOpen(async () => {
          const summary = await inTenant((tx) => requestConfirmation(tx, ctx.conversationId));
          ctx.presentation?.set({ kind: "confirm" });
          return { order: present(summary, ctx.currency) };
        }),
    }),

    confirm_order: tool({
      description:
        "Place the order. Only works after request_confirmation and when the customer's latest message is an explicit yes to the summary. If it says the menu changed, show the new summary and ask again.",
      inputSchema: z.object({}),
      execute: () =>
        whenOpen(async () => {
          const result = await inTenant((tx) =>
            confirmOrder(tx, ctx.conversationId, { isYes: isExplicitYes, currency: ctx.currency }),
          );
          if (result.status === "menu_changed") {
            return {
              confirmed: false,
              message:
                "Prices or availability changed since the summary. The order was updated and is NOT placed. Show the new summary, call request_confirmation, and ask the customer to confirm again.",
              order: present(result.summary, ctx.currency),
            };
          }
          return {
            confirmed: true,
            orderId: result.orderId,
            order: present(result.summary, ctx.currency),
          };
        }),
    }),
  };
}
