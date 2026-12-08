import { PgBoss } from "pg-boss";

export const INBOUND_QUEUE = "inbound-message";

export type InboundJob = { clientId: string; conversationId: string; messageId: string };

export type Queue = Pick<PgBoss, "send" | "work" | "stop">;

/** Starts pg-boss on the same Postgres and makes sure the queues exist. */
export async function createQueue(databaseUrl: string): Promise<PgBoss> {
  const boss = new PgBoss(databaseUrl);
  boss.on("error", (err) => console.error("pg-boss error", err));
  await boss.start();
  await boss.createQueue(INBOUND_QUEUE, { retryLimit: 5, retryDelay: 5, retryBackoff: true });
  return boss;
}

export function enqueueInbound(
  queue: Pick<PgBoss, "send">,
  job: InboundJob,
): Promise<string | null> {
  // singletonKey stops the same message from being queued twice at once.
  return queue.send(INBOUND_QUEUE, job, { singletonKey: job.messageId, startAfter: 1 });
}
