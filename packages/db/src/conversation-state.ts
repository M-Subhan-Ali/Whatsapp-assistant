import { eq } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { conversations } from "./schema.ts";

export type ConversationState = (typeof conversations.$inferSelect)["state"];

/** What can happen to a conversation. The AI and staff trigger these through tools, never by writing state directly. */
export type ConversationEvent =
  | "add_item" // customer starts or adds to an order
  | "request_confirmation" // bot asks the customer to confirm the summary
  | "confirm" // customer explicitly said yes
  | "edit_order" // customer changes the order after seeing the summary
  | "clear_order" // customer cancels the draft
  | "handoff" // escalate to the owner
  | "resume"; // owner hands the chat back to the bot

export class InvalidTransitionError extends Error {
  readonly from: ConversationState;
  readonly event: ConversationEvent;
  constructor(from: ConversationState, event: ConversationEvent, reason?: string) {
    super(`cannot ${event} while ${from}${reason ? `: ${reason}` : ""}`);
    this.name = "InvalidTransitionError";
    this.from = from;
    this.event = event;
  }
}

/**
 * Pure transition table. Throws InvalidTransitionError for anything not allowed, so a
 * confused model cannot, for example, confirm an order that was never summarised.
 *
 *   browsing --add_item--> building_order --request_confirmation--> awaiting_confirmation
 *   awaiting_confirmation --confirm--> confirmed
 *   awaiting_confirmation --edit_order--> building_order
 *   building_order | awaiting_confirmation --clear_order--> browsing
 *   confirmed --add_item--> building_order (a new order)
 *   any except handed_off --handoff--> handed_off --resume--> browsing
 */
export function nextState(
  from: ConversationState,
  event: ConversationEvent,
  ctx: { hasItems: boolean },
): ConversationState {
  if (from === "handed_off") {
    // The bot stays silent: only the owner can resume the chat.
    if (event === "resume") return "browsing";
    if (event === "handoff") return "handed_off";
    throw new InvalidTransitionError(from, event, "chat is with a human");
  }

  switch (event) {
    case "add_item":
      if (from === "browsing" || from === "building_order" || from === "confirmed") {
        return "building_order";
      }
      throw new InvalidTransitionError(from, event, "edit the order first");
    case "request_confirmation":
      if (from !== "building_order") throw new InvalidTransitionError(from, event);
      if (!ctx.hasItems) throw new InvalidTransitionError(from, event, "order is empty");
      return "awaiting_confirmation";
    case "confirm":
      if (from !== "awaiting_confirmation") throw new InvalidTransitionError(from, event);
      if (!ctx.hasItems) throw new InvalidTransitionError(from, event, "order is empty");
      return "confirmed";
    case "edit_order":
      if (from !== "awaiting_confirmation") throw new InvalidTransitionError(from, event);
      return "building_order";
    case "clear_order":
      if (from === "building_order" || from === "awaiting_confirmation") return "browsing";
      throw new InvalidTransitionError(from, event);
    case "handoff":
      return "handed_off";
    case "resume":
      throw new InvalidTransitionError(from, event, "chat is not handed off");
  }
}

export type TransitionResult = { from: ConversationState; to: ConversationState };

/**
 * Applies an event to a stored conversation. The row is locked, so two workers handling
 * messages for the same chat cannot both move it. Call inside withTenant.
 */
export async function transitionConversation(
  tx: Tx,
  conversationId: string,
  event: ConversationEvent,
): Promise<TransitionResult> {
  const [row] = await tx
    .select({ state: conversations.state, orderDraft: conversations.orderDraft })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .for("update");
  if (!row) throw new Error(`conversation not found: ${conversationId}`);

  const items = (row.orderDraft as { items?: unknown }).items;
  const hasItems = Array.isArray(items) && items.length > 0;
  const to = nextState(row.state, event, { hasItems });

  if (to !== row.state) {
    await tx
      .update(conversations)
      .set({ state: to, updatedAt: new Date() })
      .where(eq(conversations.id, conversationId));
  }
  return { from: row.state, to };
}
