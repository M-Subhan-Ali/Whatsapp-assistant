import { and, asc, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { conversations, knowledgeItems, messages, orderItems, orders } from "./schema.ts";
import { nextState, type ConversationState } from "./conversation-state.ts";
import { queueOwnerNotification } from "./owner-notifications.ts";
import {
  OrderDraftError,
  summarizeDraft,
  type DraftItem,
  type OrderDraft,
  type OrderSummary,
} from "./order-draft.ts";

function readDraft(raw: unknown): OrderDraft {
  const items = (raw as { items?: unknown } | null)?.items;
  return { items: Array.isArray(items) ? (items as DraftItem[]) : [] };
}

async function lock(tx: Tx, conversationId: string) {
  const [row] = await tx
    .select({
      clientId: conversations.clientId,
      customerId: conversations.customerId,
      state: conversations.state,
      orderDraft: conversations.orderDraft,
    })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .for("update");
  if (!row) throw new Error(`conversation not found: ${conversationId}`);
  return row;
}

/**
 * Moves a built order to "awaiting confirmation". Call it when showing the customer the
 * final summary; only after this can confirmOrder succeed.
 */
export async function requestConfirmation(tx: Tx, conversationId: string): Promise<OrderSummary> {
  const row = await lock(tx, conversationId);
  const draft = readDraft(row.orderDraft);
  const state = nextState(row.state, "request_confirmation", { hasItems: draft.items.length > 0 });
  if (state !== row.state) {
    // Stamped with the database clock, the same one that stamps messages, so "after the
    // summary" is a fair comparison even when the app server and database clocks differ.
    const [clock] = await tx.execute<{ at: string | Date }>(sql`select now() as at`);
    const at = clock!.at;
    await tx
      .update(conversations)
      .set({
        state,
        orderDraft: { items: draft.items, awaitingSince: new Date(at).toISOString() },
        updatedAt: new Date(),
      })
      .where(eq(conversations.id, conversationId));
  }
  return summarizeDraft(state, draft);
}

export type ConfirmResult =
  | { status: "confirmed"; orderId: string; summary: OrderSummary; alreadyConfirmed: boolean }
  | { status: "menu_changed"; summary: OrderSummary };

/**
 * Turns the draft into a real order. Every check must pass:
 *   1. the conversation is awaiting confirmation (the summary was prepared and not edited since),
 *   2. the summary was actually sent to the customer, and they answered AFTER it. A yes typed
 *      earlier cannot be reused, so the order is never placed before the customer sees it,
 *   3. that answer is typed or tapped, never a voice note: a transcript can mishear "yes",
 *   4. the answer is an explicit yes (`isYes`),
 *   5. every item is still available at the price the customer was shown.
 * If prices or availability changed, the draft is refreshed and the customer must confirm
 * again. Calling it twice never creates two orders. Call inside withTenant.
 */
export async function confirmOrder(
  tx: Tx,
  conversationId: string,
  opts: { isYes: (text: string) => boolean; currency: string },
): Promise<ConfirmResult> {
  const row = await lock(tx, conversationId);
  const draft = readDraft(row.orderDraft);

  if (row.state === "confirmed") {
    const [existing] = await tx
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.conversationId, conversationId))
      .orderBy(desc(orders.createdAt))
      .limit(1);
    if (existing) {
      return {
        status: "confirmed",
        orderId: existing.id,
        summary: summarizeDraft(row.state, draft),
        alreadyConfirmed: true,
      };
    }
  }

  // Throws InvalidTransitionError unless the state is awaiting_confirmation.
  const confirmed: ConversationState = nextState(row.state, "confirm", {
    hasItems: draft.items.length > 0,
  });

  await assertCustomerAgreed(tx, conversationId, row.orderDraft, opts.isYes);

  const current = await tx
    .select()
    .from(knowledgeItems)
    .where(
      inArray(
        knowledgeItems.id,
        draft.items.map((i) => i.itemId),
      ),
    );
  const byId = new Map(current.map((k) => [k.id, k]));
  const refreshed: DraftItem[] = [];
  let changed = false;
  for (const item of draft.items) {
    const now = byId.get(item.itemId);
    if (!now || !now.available || now.priceMinor == null) {
      changed = true; // gone or unavailable: drop it
      continue;
    }
    if (now.priceMinor !== item.unitPriceMinor || now.name !== item.name) changed = true;
    refreshed.push({ ...item, name: now.name, unitPriceMinor: now.priceMinor });
  }

  if (changed) {
    const state: ConversationState = refreshed.length > 0 ? "building_order" : "browsing";
    await tx
      .update(conversations)
      .set({ orderDraft: { items: refreshed }, state, updatedAt: new Date() })
      .where(eq(conversations.id, conversationId));
    return { status: "menu_changed", summary: summarizeDraft(state, { items: refreshed }) };
  }

  const summary = summarizeDraft(confirmed, draft);
  const [order] = await tx
    .insert(orders)
    .values({
      clientId: row.clientId,
      conversationId,
      customerId: row.customerId,
      totalMinor: summary.totalMinor,
      currency: opts.currency,
    })
    .returning({ id: orders.id });
  await tx.insert(orderItems).values(
    draft.items.map((i) => ({
      clientId: row.clientId,
      orderId: order!.id,
      knowledgeItemId: i.itemId,
      name: i.name,
      unitPriceMinor: i.unitPriceMinor,
      quantity: i.qty,
    })),
  );
  await tx
    .update(conversations)
    .set({ state: confirmed, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));
  await queueOwnerNotification(tx, { clientId: row.clientId, kind: "new_order", refId: order!.id });

  return { status: "confirmed", orderId: order!.id, summary, alreadyConfirmed: false };
}

/**
 * Throws unless the customer answered the order summary, after seeing it, with a typed or
 * tapped explicit yes. Each failure explains what to do next, because the model reads it.
 */
async function assertCustomerAgreed(
  tx: Tx,
  conversationId: string,
  rawDraft: unknown,
  isYes: (text: string) => boolean,
): Promise<void> {
  const since = (rawDraft as { awaitingSince?: unknown } | null)?.awaitingSince;
  if (typeof since !== "string") {
    throw new OrderDraftError(
      "the order summary was never requested; call request_confirmation and show it to the customer",
    );
  }

  // The first real reply after the summary was prepared is the message that showed it.
  const [shown] = await tx
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, "outbound"),
        ne(messages.type, "notice"),
        gt(messages.createdAt, new Date(since)),
      ),
    )
    .orderBy(asc(messages.createdAt))
    .limit(1);
  if (!shown) {
    throw new OrderDraftError(
      "the customer has not seen the summary yet; send it and wait for their answer, then confirm on their next message",
    );
  }

  const [latest] = await tx
    .select({ type: messages.type, body: messages.body, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.direction, "inbound")))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  if (!latest || latest.createdAt <= shown.createdAt) {
    throw new OrderDraftError(
      "the customer has not answered since the summary was shown; wait for their reply",
    );
  }
  if (latest.type === "audio") {
    throw new OrderDraftError(
      "the customer's latest message is a voice note; a spoken yes is not enough because it can be misheard. Ask them to tap Confirm or type YES",
    );
  }
  if (!latest.body || !isYes(latest.body)) {
    throw new OrderDraftError(
      "the customer has not said an explicit yes to the summary; show the summary and ask them to confirm",
    );
  }
}
