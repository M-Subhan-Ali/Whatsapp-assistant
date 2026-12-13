import { tool } from "ai";
import { z } from "zod";
import { formatMoney } from "@app/core";
import {
  getOrderSummary,
  InvalidTransitionError,
  OrderDraftError,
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
        guarded(async () => ({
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
  };
}
