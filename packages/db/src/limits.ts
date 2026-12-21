import { and, count, eq, gt } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { messages } from "./schema.ts";
import { getSpendTodayMicros } from "./usage.ts";

/** How much one customer and one client may use. Tuned so real customers never notice. */
export type TurnLimits = {
  /** Messages one customer may send per minute before the bot stops answering. */
  messagesPerMinute: number;
  messagesPerHour: number;
  /** Replies the bot may send in one conversation per day before the owner takes over. */
  botRepliesPerDay: number;
};

export const DEFAULT_LIMITS: TurnLimits = {
  messagesPerMinute: 15,
  messagesPerHour: 120,
  botRepliesPerDay: 60,
};

/** Whoever runs the platform is warned once a business has used this share of its daily AI limit. */
export const COST_WARNING_FRACTION = 0.8;

export type LimitDecision =
  /**
   * Go ahead. `nearCeiling` is set when the business is close to its daily limit (see
   * COST_WARNING_FRACTION), so the caller can warn without refusing anything.
   */
  | { action: "allow"; nearCeiling?: { spentMicros: number; ceilingMicros: number } }
  /** Too many messages too fast: say nothing, spend nothing. */
  | { action: "drop"; reason: "rate_limit_minute" | "rate_limit_hour" }
  /** The chat has gone on too long for a bot: hand it to the owner. */
  | { action: "handoff"; reason: "turn_cap" }
  /** The client's daily AI budget is used up: use the "we'll reply soon" fallback, no AI call. */
  | { action: "pause"; reason: "cost_ceiling"; spentMicros: number; ceilingMicros: number };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

async function countMessages(
  tx: Tx,
  conversationId: string,
  direction: "inbound" | "outbound",
  since: Date,
): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, direction),
        gt(messages.createdAt, since),
      ),
    );
  return row?.n ?? 0;
}

/**
 * Decides, before any AI is paid for, whether this conversation may get a reply now.
 * Checked cheapest and most abusive first: message flood, then a runaway conversation,
 * then the client's daily budget. `ceilingMicros` is null for clients with no ceiling.
 * Call inside withTenant.
 */
export async function evaluateTurnLimits(
  tx: Tx,
  input: {
    clientId: string;
    conversationId: string;
    timeZone: string;
    ceilingMicros: number | null;
    now: Date;
    limits?: TurnLimits;
  },
): Promise<LimitDecision> {
  const limits = input.limits ?? DEFAULT_LIMITS;
  const at = input.now.getTime();

  const lastMinute = await countMessages(
    tx,
    input.conversationId,
    "inbound",
    new Date(at - MINUTE),
  );
  if (lastMinute > limits.messagesPerMinute) {
    return { action: "drop", reason: "rate_limit_minute" };
  }
  const lastHour = await countMessages(tx, input.conversationId, "inbound", new Date(at - HOUR));
  if (lastHour > limits.messagesPerHour) return { action: "drop", reason: "rate_limit_hour" };

  const botReplies = await countMessages(tx, input.conversationId, "outbound", new Date(at - DAY));
  if (botReplies >= limits.botRepliesPerDay) return { action: "handoff", reason: "turn_cap" };

  if (input.ceilingMicros !== null) {
    const spentMicros = await getSpendTodayMicros(tx, input.clientId, input.timeZone, input.now);
    if (spentMicros >= input.ceilingMicros) {
      return {
        action: "pause",
        reason: "cost_ceiling",
        spentMicros,
        ceilingMicros: input.ceilingMicros,
      };
    }
    if (spentMicros >= input.ceilingMicros * COST_WARNING_FRACTION) {
      return {
        action: "allow",
        nearCeiling: { spentMicros, ceilingMicros: input.ceilingMicros },
      };
    }
  }
  return { action: "allow" };
}
