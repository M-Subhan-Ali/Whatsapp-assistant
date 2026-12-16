import { detectEscalation, handoffNotice, type Logger } from "@app/core";
import {
  claimPendingInbound,
  getInboundContext,
  handOffConversation,
  queueOutboundMessage,
  withTenant,
} from "@app/db";
import type { Db, InboundJob, OutboundJob } from "@app/db";
import { buildTestReply } from "./reply.ts";

export type HandlerDeps = {
  db: Db;
  log: Logger;
  enqueueOutbound: (job: OutboundJob) => Promise<unknown>;
};

/**
 * Handles one inbound-message job. Customers send bursts of short messages, so each job
 * first checks (under a lock on the chat) whether it should answer: only the last job of a
 * burst does, and it answers everything the customer said since the last reply as one turn.
 * The reply is saved and queued in the same transaction, so a failure never leaves a reply
 * without a job, and a retry never answers twice.
 */
export async function handleInbound(deps: HandlerDeps, job: InboundJob): Promise<void> {
  const { db, log } = deps;

  const ctx = await withTenant(db, job.clientId, (tx) => getInboundContext(tx, job.messageId));
  // Not found can mean the API's transaction has not committed yet: throw so the job retries.
  if (!ctx) throw new Error(`inbound message ${job.messageId} not found`);
  if (ctx.direction !== "inbound") return;

  const outcome = await withTenant(db, job.clientId, async (tx) => {
    const claim = await claimPendingInbound(tx, ctx.conversationId, job.messageId);
    if (claim.action === "skip") return claim.reason;

    const texts = claim.pending.flatMap((m) => (m.type === "text" && m.body ? [m.body] : []));
    const combined = texts.join("\n");

    // Complaints, refund demands and requests for a person go straight to the owner,
    // before any AI runs: it is free, instant, and cannot be argued out of it.
    const reason = combined ? detectEscalation(combined) : null;
    if (reason) {
      await handOffConversation(
        tx,
        ctx.conversationId,
        reason,
        "Flagged from the customer's message",
      );
      const messageId = await queueOutboundMessage(tx, {
        clientId: job.clientId,
        conversationId: ctx.conversationId,
        body: handoffNotice(combined),
      });
      await deps.enqueueOutbound({ clientId: job.clientId, messageId });
      return `handed_off:${reason}`;
    }

    const messageId = await queueOutboundMessage(tx, {
      clientId: job.clientId,
      conversationId: ctx.conversationId,
      body: buildTestReply(claim.pending),
    });
    await deps.enqueueOutbound({ clientId: job.clientId, messageId });
    return `replied:${claim.pending.length}`;
  });

  log.info({ conversationId: ctx.conversationId, outcome }, "inbound handled");
}
