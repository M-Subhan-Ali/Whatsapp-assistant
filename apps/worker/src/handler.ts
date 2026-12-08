import type { Logger } from "@app/core";
import { getInboundContext, queueOutboundMessage, withTenant } from "@app/db";
import type { Db, InboundJob, OutboundJob } from "@app/db";
import { buildTestReply } from "./reply.ts";

export type HandlerDeps = {
  db: Db;
  log: Logger;
  enqueueOutbound: (job: OutboundJob) => Promise<unknown>;
};

/**
 * Handles one inbound-message job: load the message and queue a reply. The reply is
 * saved and queued in one transaction, so a failure never leaves a reply without a job.
 */
export async function handleInbound(deps: HandlerDeps, job: InboundJob): Promise<void> {
  const { db, log } = deps;

  const ctx = await withTenant(db, job.clientId, (tx) => getInboundContext(tx, job.messageId));
  // Not found can mean the API's transaction has not committed yet: throw so the job retries.
  if (!ctx) throw new Error(`inbound message ${job.messageId} not found`);

  if (ctx.direction !== "inbound") return;
  if (ctx.conversationState === "handed_off") {
    log.info({ conversationId: ctx.conversationId }, "conversation handed off, staying silent");
    return;
  }

  const text = buildTestReply(ctx);
  await withTenant(db, job.clientId, async (tx) => {
    const messageId = await queueOutboundMessage(tx, {
      clientId: job.clientId,
      conversationId: ctx.conversationId,
      body: text,
    });
    await deps.enqueueOutbound({ clientId: job.clientId, messageId });
  });
  log.info({ conversationId: ctx.conversationId }, "reply queued");
}
