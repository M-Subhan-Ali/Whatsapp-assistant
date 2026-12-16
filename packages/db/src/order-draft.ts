import { eq, inArray } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { conversations, knowledgeItems } from "./schema.ts";
import { listKnowledge } from "./knowledge.ts";
import { nextState, type ConversationState } from "./conversation-state.ts";

/** One line of a draft. Name and price are copied from the database, never from the model. */
export type DraftItem = { itemId: string; name: string; qty: number; unitPriceMinor: number };
export type OrderDraft = { items: DraftItem[] };

export type DraftChange =
  | { action: "add"; itemId: string; qty: number }
  | { action: "set_qty"; itemId: string; qty: number }
  | { action: "remove"; itemId: string };

export type OrderSummary = {
  state: ConversationState;
  items: (DraftItem & { lineTotalMinor: number })[];
  totalMinor: number;
};

export const MAX_QTY_PER_ITEM = 50;

/** An expected, explainable failure. Tools turn these into messages the model can act on. */
export class OrderDraftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderDraftError";
  }
}

export function summarizeDraft(state: ConversationState, draft: OrderDraft): OrderSummary {
  const items = draft.items.map((i) => ({ ...i, lineTotalMinor: i.qty * i.unitPriceMinor }));
  return { state, items, totalMinor: items.reduce((sum, i) => sum + i.lineTotalMinor, 0) };
}

function readDraft(raw: unknown): OrderDraft {
  const items = (raw as { items?: unknown } | null)?.items;
  return { items: Array.isArray(items) ? (items as DraftItem[]) : [] };
}

// ---------------------------------------------------------------- search

export type MenuMatch = {
  itemId: string;
  name: string;
  priceMinor: number | null;
  description: string | null;
  kind: string;
};

const tokens = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Finds orderable items for a customer's words, matching names, aliases and descriptions.
 * An empty query lists the whole menu. Only available items are returned.
 */
export async function searchMenu(tx: Tx, query: string, limit = 8): Promise<MenuMatch[]> {
  const rows = (await listKnowledge(tx)).filter(
    (r) => r.kind === "menu_item" || r.kind === "service",
  );
  const q = query.trim().toLowerCase();
  const qTokens = tokens(q);

  const scored = rows.map((r) => {
    const name = r.name.toLowerCase();
    const aliases = ((r.data as { aliases?: unknown })?.aliases ?? []) as unknown[];
    const aliasList = aliases.map((a) => String(a).toLowerCase());
    const nameTokens = new Set([...tokens(name), ...aliasList.flatMap(tokens)]);
    const descTokens = new Set(tokens(r.description ?? ""));

    let score = 0;
    if (!q) score = 1;
    else {
      if (name === q || aliasList.includes(q)) score += 100;
      else if (name.includes(q) || aliasList.some((a) => a.includes(q))) score += 60;
      for (const t of qTokens) {
        if (nameTokens.has(t)) score += 10;
        else if (descTokens.has(t)) score += 3;
      }
    }
    return { r, score };
  });

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.r.name.localeCompare(b.r.name))
    .slice(0, limit)
    .map(({ r }) => ({
      itemId: r.id,
      name: r.name,
      priceMinor: r.priceMinor,
      description: r.description,
      kind: r.kind,
    }));
}

// ---------------------------------------------------------------- draft

async function lockConversation(tx: Tx, conversationId: string) {
  const [row] = await tx
    .select({ state: conversations.state, orderDraft: conversations.orderDraft })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .for("update");
  if (!row) throw new Error(`conversation not found: ${conversationId}`);
  return row;
}

/**
 * Applies changes to a conversation's order draft and moves its state to match.
 * Everything is validated before anything is saved, so a bad change leaves the draft untouched.
 * Prices always come from the knowledge table. Call inside withTenant.
 */
export async function updateOrderDraft(
  tx: Tx,
  conversationId: string,
  changes: DraftChange[],
): Promise<OrderSummary> {
  if (changes.length === 0) throw new OrderDraftError("no changes given");

  const row = await lockConversation(tx, conversationId);
  // The bot stays out of chats that are with a human: this throws InvalidTransitionError.
  if (row.state === "handed_off") nextState(row.state, "add_item", { hasItems: true });

  let state: ConversationState = row.state;
  // A confirmed order is finished; changes start a fresh one.
  let items: DraftItem[] = state === "confirmed" ? [] : readDraft(row.orderDraft).items;
  if (state === "awaiting_confirmation") state = nextState(state, "edit_order", { hasItems: true });

  const ids = [...new Set(changes.map((c) => c.itemId))];
  const known = await tx.select().from(knowledgeItems).where(inArray(knowledgeItems.id, ids));
  const byId = new Map(known.map((k) => [k.id, k]));
  items = items.map((i) => ({ ...i }));

  for (const change of changes) {
    const at = items.findIndex((i) => i.itemId === change.itemId);

    if (change.action === "remove") {
      if (at < 0) throw new OrderDraftError("that item is not in the order");
      items.splice(at, 1);
      continue;
    }

    if (!Number.isInteger(change.qty) || change.qty < 1 || change.qty > MAX_QTY_PER_ITEM) {
      throw new OrderDraftError(`quantity must be a whole number from 1 to ${MAX_QTY_PER_ITEM}`);
    }

    if (change.action === "set_qty") {
      if (at < 0) throw new OrderDraftError("that item is not in the order; add it first");
      items[at]!.qty = change.qty;
      continue;
    }

    const item = byId.get(change.itemId);
    if (
      !item ||
      !item.available ||
      item.priceMinor == null ||
      (item.kind !== "menu_item" && item.kind !== "service")
    ) {
      throw new OrderDraftError("that item is not on the menu or is unavailable; search the menu");
    }
    if (at >= 0) {
      const qty = items[at]!.qty + change.qty;
      if (qty > MAX_QTY_PER_ITEM) {
        throw new OrderDraftError(`at most ${MAX_QTY_PER_ITEM} of one item per order`);
      }
      items[at]!.qty = qty;
    } else {
      items.push({
        itemId: item.id,
        name: item.name,
        qty: change.qty,
        unitPriceMinor: item.priceMinor,
      });
    }
  }

  if (items.length > 0) {
    if (state === "browsing" || state === "confirmed") {
      state = nextState(state, "add_item", { hasItems: true });
    }
  } else if (state === "building_order") {
    state = nextState(state, "clear_order", { hasItems: false });
  }

  await tx
    .update(conversations)
    // A successful change means the bot understood the customer, so the failure streak ends.
    .set({ orderDraft: { items }, state, failedAttempts: 0, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));
  return summarizeDraft(state, { items });
}

/** Reads the current draft with line totals and the total. Read-only. */
export async function getOrderSummary(tx: Tx, conversationId: string): Promise<OrderSummary> {
  const [row] = await tx
    .select({ state: conversations.state, orderDraft: conversations.orderDraft })
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  if (!row) throw new Error(`conversation not found: ${conversationId}`);
  return summarizeDraft(row.state, readDraft(row.orderDraft));
}
