/**
 * What each kind of dashboard user may do. The owner runs the business; staff handle the day
 * to day (orders, chats, handoffs) but cannot change how the assistant is set up.
 * Every dashboard action checks this, and the check lives in one place so it cannot drift.
 */

export type Role = "owner" | "staff";

export type Action =
  | "view_today"
  | "view_orders"
  | "update_order_status"
  | "view_conversations"
  | "take_over_chat"
  | "resolve_handoff"
  | "view_results"
  | "edit_menu"
  | "edit_settings"
  | "manage_staff";

const STAFF_ACTIONS: ReadonlySet<Action> = new Set<Action>([
  "view_today",
  "view_orders",
  "update_order_status",
  "view_conversations",
  "take_over_chat",
  "resolve_handoff",
  "view_results",
]);

/** The actions only an owner may do. */
export const OWNER_ONLY_ACTIONS: readonly Action[] = ["edit_menu", "edit_settings", "manage_staff"];

export function can(role: Role, action: Action): boolean {
  return role === "owner" || STAFF_ACTIONS.has(action);
}
