import { detectEscalation, handoffNotice, type Logger } from "@app/core";
import { getInboundContext, handOffConversation, queueOutboundMessage, withTenant } from "@app/db";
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

  // Complaints, refund demands and requests for a person go straight to the owner,
  // before any AI runs: it is free, instant, and cannot be argued out of it.
  const reason = ctx.type === "text" && ctx.body ? detectEscalation(ctx.body) : null;
  if (reason) {
    await withTenant(db, job.clientId, async (tx) => {
      const { alreadyHandedOff } = await handOffConversation(
        tx,
        ctx.conversationId,
        reason,
        "Flagged from the customer's message",
      );
      if (alreadyHandedOff) return;
      const messageId = await queueOutboundMessage(tx, {
        clientId: job.clientId,
        conversationId: ctx.conversationId,
        body: handoffNotice(ctx.body!),
      });
      await deps.enqueueOutbound({ clientId: job.clientId, messageId });
    });
    log.info({ conversationId: ctx.conversationId, reason }, "handed off to the owner");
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
