import { waMessageCostMicros, type Logger, type WaRateCard } from "@app/core";
import { applyStatusUpdate, withTenant } from "@app/db";
import type { Db, StatusJob } from "@app/db";

/**
 * Applies one delivery-status job. A status can arrive before our send transaction has
 * committed, so an unknown message throws and pg-boss retries; on the last attempt it is dropped.
 */
export async function handleStatus(
  deps: { db: Db; log: Logger; rateCard?: WaRateCard | null },
  job: StatusJob,
  opts: { finalAttempt: boolean },
): Promise<"updated" | "ignored" | "dropped"> {
  const { clientId, ...update } = job;
  const costMicros = waMessageCostMicros(update.pricingCategory, deps.rateCard ?? null);
  const result = await withTenant(deps.db, clientId, (tx) =>
    applyStatusUpdate(tx, update, { costMicros }),
  );
  if (result === "not_found") {
    if (!opts.finalAttempt) throw new Error(`message ${job.waMessageId} not found yet`);
    deps.log.warn({ waMessageId: job.waMessageId }, "status for unknown message, dropping");
    return "dropped";
  }
  return result;
}
