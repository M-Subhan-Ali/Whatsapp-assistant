import { detectEscalation, handoffNotice, type Logger } from "@app/core";
import {
  claimPendingInbound,
  getInboundContext,
  handOffConversation,
  queueOutboundMessage,
  withTenant,
} from "@app/db";
import type { Db, InboundJob, OutboundJob, PendingMessage } from "@app/db";
import { LoggingAlertNotifier, type AlertNotifier } from "./alerts.ts";
import { handleAiFailure } from "./ai/failure.ts";
import { needsTranscript, transcribePending, type VoiceDeps } from "./ai/transcribe.ts";
import {
  prepareAiTurn,
  runAndCommitTurn,
  type AiDeps,
  type PreparedTurn,
  type TurnDeps,
} from "./ai/reply-turn.ts";
import { buildTestReply, customerWords } from "./reply.ts";

export type HandlerDeps = {
  db: Db;
  log: Logger;
  enqueueOutbound: (job: OutboundJob) => Promise<unknown>;
  /** The AI model. Without it the worker only echoes messages (development, no API key yet). */
  ai?: AiDeps;
  /** Tells the owner about outages. Defaults to the log and Sentry. */
  notifier?: AlertNotifier;
  /** Turns voice notes into text. Without it, voice notes get a "please type" reply. */
  voice?: VoiceDeps;
  now?: () => Date;
};

/**
 * Handles one inbound-message job. Customers send bursts of short messages, so each job
 * first checks (under a lock on the chat) whether it should answer: only the last job of a
 * burst does, and it answers everything the customer said since the last reply as one turn.
 *
 *  1. A short transaction decides: skip, hand off on a complaint, apply the rate, turn and cost
 *     limits, and load what the AI needs.
 *  2. The AI runs with no lock held, because it takes seconds.
 *  3. A second short transaction queues the reply, unless the chat changed in the meantime.
 *
 * A retry never answers twice, and the customer is never left without a reply or a notice.
 */
export async function handleInbound(
  deps: HandlerDeps,
  job: InboundJob,
  /** Set on the second pass, once voice notes have been turned into text. */
  opts: { afterTranscription?: boolean } = {},
): Promise<void> {
  const { db, log } = deps;
  const turnDeps = deps.ai
    ? ({
        db,
        log,
        enqueueOutbound: deps.enqueueOutbound,
        notifier: deps.notifier ?? new LoggingAlertNotifier(log),
        ai: deps.ai,
        now: deps.now ?? (() => new Date()),
      } satisfies TurnDeps)
    : null;

  const ctx = await withTenant(db, job.clientId, (tx) => getInboundContext(tx, job.messageId));
  // Not found can mean the API's transaction has not committed yet: throw so the job retries.
  if (!ctx) throw new Error(`inbound message ${job.messageId} not found`);
  if (ctx.direction !== "inbound") return;

  const first = await withTenant(
    db,
    job.clientId,
    async (
      tx,
    ): Promise<
      { outcome: string } | { transcribe: PendingMessage[] } | { prepared: PreparedTurn }
    > => {
      const claim = await claimPendingInbound(tx, ctx.conversationId, job.messageId);
      if (claim.action === "skip") return { outcome: claim.reason };

      // Voice notes are transcribed first, outside this transaction (it is a slow network call),
      // and then the whole job runs again as if the customer had typed.
      if (deps.voice && !opts.afterTranscription && claim.pending.some(needsTranscript)) {
        return { transcribe: claim.pending };
      }

      const combined = customerWords(claim.pending).join("\n");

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
        return { outcome: `handed_off:${reason}` };
      }

      if (!turnDeps) {
        const messageId = await queueOutboundMessage(tx, {
          clientId: job.clientId,
          conversationId: ctx.conversationId,
          body: buildTestReply(claim.pending),
        });
        await deps.enqueueOutbound({ clientId: job.clientId, messageId });
        return { outcome: `replied:${claim.pending.length}` };
      }

      return {
        prepared: await prepareAiTurn(tx, turnDeps, {
          clientId: job.clientId,
          conversationId: ctx.conversationId,
          pending: claim.pending,
        }),
      };
    },
  );

  if ("transcribe" in first) {
    const result = await transcribePending(
      { db, log, enqueueOutbound: deps.enqueueOutbound, voice: deps.voice! },
      { clientId: job.clientId, conversationId: ctx.conversationId, pending: first.transcribe },
    );
    if (result.kind === "ready") return handleInbound(deps, job, { afterTranscription: true });
    log.info({ conversationId: ctx.conversationId, outcome: result.outcome }, "inbound handled");
    return;
  }

  let outcome: string;
  if ("outcome" in first) {
    outcome = first.outcome;
  } else if (first.prepared.kind === "done") {
    outcome = first.prepared.outcome;
  } else if (first.prepared.kind === "failure") {
    const f = first.prepared;
    await handleAiFailure(turnDeps!, {
      clientId: f.clientId,
      conversationId: f.conversationId,
      customerText: f.customerText,
      defaultLanguage: f.defaultLanguage,
      cause: f.cause,
    });
    outcome = `failed:${f.cause}`;
  } else {
    outcome = await runAndCommitTurn(turnDeps!, first.prepared.turn);
  }

  log.info({ conversationId: ctx.conversationId, outcome }, "inbound handled");
}
