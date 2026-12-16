import { PgBoss } from "pg-boss";
import { INBOUND_DEBOUNCE_SECONDS } from "./pending-inbound.ts";

export const INBOUND_QUEUE = "inbound-message";
export const OUTBOUND_QUEUE = "outbound-message";

export type InboundJob = { clientId: string; conversationId: string; messageId: string };
export type OutboundJob = { clientId: string; messageId: string };

export type Queue = Pick<PgBoss, "send" | "work" | "stop">;

const RETRY = { retryLimit: 5, retryDelay: 5, retryBackoff: true };

/** Starts pg-boss on the same Postgres and makes sure the queues exist. */
export async function createQueue(databaseUrl: string): Promise<PgBoss> {
  const boss = new PgBoss(databaseUrl);
  boss.on("error", (err) => console.error("pg-boss error", err));
  await boss.start();
  await boss.createQueue(INBOUND_QUEUE, RETRY);
  await boss.createQueue(OUTBOUND_QUEUE, RETRY);
  await boss.createQueue(STATUS_QUEUE, RETRY);
  return boss;
}

export function enqueueInbound(
  queue: Pick<PgBoss, "send">,
  job: InboundJob,
): Promise<string | null> {
  // singletonKey stops the same message from being queued twice at once.
  return queue.send(INBOUND_QUEUE, job, {
    singletonKey: job.messageId,
    startAfter: INBOUND_DEBOUNCE_SECONDS,
  });
}

export function enqueueOutbound(
  queue: Pick<PgBoss, "send">,
  job: OutboundJob,
): Promise<string | null> {
  return queue.send(OUTBOUND_QUEUE, job, { singletonKey: job.messageId, startAfter: 1 });
}

export const STATUS_QUEUE = "status-update";

export type StatusJob = { clientId: string } & import("./status.ts").StatusUpdate;

export function enqueueStatus(queue: Pick<PgBoss, "send">, job: StatusJob): Promise<string | null> {
  return queue.send(STATUS_QUEUE, job, { singletonKey: `${job.waMessageId}:${job.status}` });
}
