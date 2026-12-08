import { enqueueInbound, storeInboundMessage, withTenant } from "@app/db";
import type { Db, InboundJob, InboundMessage, TenantRef } from "@app/db";

export type Enqueue = (job: InboundJob) => Promise<unknown>;

/**
 * Stores inbound messages and queues one job per new message. Duplicates (Meta
 * retries) are skipped. Everything runs in one transaction: if queueing fails the
 * insert is rolled back, so Meta's retry is treated as new, never silently lost.
 */
export async function ingestInbound(
  db: Db,
  enqueue: Enqueue,
  tenant: TenantRef,
  inbound: InboundMessage[],
): Promise<{ stored: number; duplicates: number }> {
  let stored = 0;
  let duplicates = 0;
  await withTenant(db, tenant.clientId, async (tx) => {
    for (const msg of inbound) {
      const saved = await storeInboundMessage(tx, tenant, msg);
      if (!saved) {
        duplicates++;
        continue;
      }
      await enqueue({ clientId: tenant.clientId, ...saved });
      stored++;
    }
  });
  return { stored, duplicates };
}

export const queueEnqueue =
  (queue: Parameters<typeof enqueueInbound>[0]): Enqueue =>
  (job) =>
    enqueueInbound(queue, job);
