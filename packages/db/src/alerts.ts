import { and, desc, eq, gt, isNull } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { alerts } from "./schema.ts";

export type AlertKind =
  | "ai_down"
  | "cost_ceiling" // the daily AI budget is used up
  | "cost_warning"; // the daily AI budget is nearly used up

/** One alert per client and kind per this many minutes, so an outage is one alert, not hundreds. */
export const ALERT_DEDUPE_MINUTES = 15;

/**
 * Records something the owner should know about. If the same kind of alert was already raised
 * for this client recently, nothing is added and `created` is false: callers only notify the
 * owner when it is true. Call inside withTenant.
 */
export async function raiseAlert(
  tx: Tx,
  input: {
    clientId: string;
    conversationId?: string;
    kind: AlertKind;
    message: string;
    now?: Date;
    dedupeMinutes?: number;
  },
): Promise<{ created: boolean; alertId: string }> {
  const now = input.now ?? new Date();
  const since = new Date(now.getTime() - (input.dedupeMinutes ?? ALERT_DEDUPE_MINUTES) * 60_000);

  const [recent] = await tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.clientId, input.clientId),
        eq(alerts.kind, input.kind),
        gt(alerts.createdAt, since),
      ),
    )
    .orderBy(desc(alerts.createdAt))
    .limit(1);
  if (recent) return { created: false, alertId: recent.id };

  const [row] = await tx
    .insert(alerts)
    .values({
      clientId: input.clientId,
      conversationId: input.conversationId ?? null,
      kind: input.kind,
      message: input.message.slice(0, 1000),
      createdAt: now,
    })
    .returning({ id: alerts.id });
  return { created: true, alertId: row!.id };
}

/** Alerts the owner has not dealt with yet, newest first. */
export function listOpenAlerts(tx: Tx) {
  return tx.select().from(alerts).where(isNull(alerts.resolvedAt)).orderBy(desc(alerts.createdAt));
}
