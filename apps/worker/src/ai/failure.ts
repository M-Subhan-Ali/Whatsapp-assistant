import { aiDownNotice, handoffNotice, type Logger } from "@app/core";
import {
  handOffConversation,
  hasRecentNotice,
  queueOutboundMessage,
  raiseAlert,
  withTenant,
} from "@app/db";
import type { AlertKind, Db, OutboundJob } from "@app/db";
import type { AlertNotifier } from "../alerts.ts";

/** Why the AI could not answer this turn. */
export type AiFailureCause =
  | "model_error" // the provider is down or erroring
  | "step_limit" // the model looped on tools without answering
  | "empty_reply" // the model returned nothing
  | "cost_ceiling" // the client's daily AI budget is used up
  | "guardrail" // the model twice produced a reply we refuse to send (wrong price, too long)
  | "turn_cap"; // this conversation has run too long for a bot

export type FailureDeps = {
  db: Db;
  log: Logger;
  notifier: AlertNotifier;
  enqueueOutbound: (job: OutboundJob) => Promise<unknown>;
  now?: () => Date;
};

export type FailureInput = {
  clientId: string;
  conversationId: string;
  /** What the customer said, only used to pick the language of the message. */
  customerText: string;
  defaultLanguage: string;
  cause: AiFailureCause;
  detail?: string;
};

export type FailureOutcome = {
  action: "holding_notice" | "handed_off";
  noticeQueued: boolean;
  alertRaised: boolean;
  /** True when trying again later could succeed, so the job should be retried. */
  retry: boolean;
};

/** One holding notice per conversation per this long, however many messages arrive meanwhile. */
const NOTICE_COOLDOWN_MS = 10 * 60_000;

const ALERT_FOR: Partial<
  Record<AiFailureCause, { kind: AlertKind; message: (c: string) => string }>
> = {
  model_error: {
    kind: "ai_down",
    message: (detail) =>
      `AI replies are failing${detail}. Customers get a "we'll reply soon" message. Check the AI provider and API key.`,
  },
  step_limit: {
    kind: "ai_down",
    message: (detail) =>
      `The AI keeps looping without answering${detail}. Customers get a "we'll reply soon" message.`,
  },
  empty_reply: {
    kind: "ai_down",
    message: (detail) =>
      `The AI returned empty replies${detail}. Customers get a "we'll reply soon" message.`,
  },
  cost_ceiling: {
    kind: "cost_ceiling",
    message: () =>
      `The daily AI budget is used up, so the assistant is paused until tomorrow. Customers get a "we'll reply soon" message.`,
  },
};

/**
 * What to do when the AI cannot give a reply this turn. The customer is never left with
 * silence, and never gets a wrong answer:
 *  - Provider trouble or budget used up: send one short "we'll reply soon" notice and alert
 *    the owner (once per outage, not per message). The notice does not count as an answer, so
 *    the customer's question is still answered when the AI is back. Provider trouble is worth
 *    retrying (`retry: true`); a used-up budget is not.
 *  - A reply we refuse to send, or a conversation that ran too long: hand the chat to the owner.
 */
export async function handleAiFailure(
  deps: FailureDeps,
  input: FailureInput,
): Promise<FailureOutcome> {
  const { db, log } = deps;
  const now = deps.now?.() ?? new Date();

  if (input.cause === "guardrail" || input.cause === "turn_cap") {
    const queued = await withTenant(db, input.clientId, async (tx) => {
      const note =
        input.cause === "turn_cap"
          ? "This conversation reached the daily reply limit"
          : `The assistant could not produce a safe reply${input.detail ? `: ${input.detail}` : ""}`;
      const { alreadyHandedOff } = await handOffConversation(
        tx,
        input.conversationId,
        "other",
        note,
      );
      if (alreadyHandedOff) return false;
      const messageId = await queueOutboundMessage(tx, {
        clientId: input.clientId,
        conversationId: input.conversationId,
        body: handoffNotice(input.customerText, input.defaultLanguage),
      });
      await deps.enqueueOutbound({ clientId: input.clientId, messageId });
      return true;
    });
    log.warn({ conversationId: input.conversationId, cause: input.cause }, "handed off to owner");
    return { action: "handed_off", noticeQueued: queued, alertRaised: false, retry: false };
  }

  const alertSpec = ALERT_FOR[input.cause]!;
  const detail = input.detail ? ` (${input.detail})` : "";
  const { noticeQueued, alert } = await withTenant(db, input.clientId, async (tx) => {
    let queued = false;
    if (
      !(await hasRecentNotice(
        tx,
        input.conversationId,
        new Date(now.getTime() - NOTICE_COOLDOWN_MS),
      ))
    ) {
      const messageId = await queueOutboundMessage(tx, {
        clientId: input.clientId,
        conversationId: input.conversationId,
        body: aiDownNotice(input.customerText, input.defaultLanguage),
        kind: "notice",
      });
      await deps.enqueueOutbound({ clientId: input.clientId, messageId });
      queued = true;
    }
    const raised = await raiseAlert(tx, {
      clientId: input.clientId,
      conversationId: input.conversationId,
      kind: alertSpec.kind,
      message: alertSpec.message(detail),
      now,
    });
    return { noticeQueued: queued, alert: raised };
  });

  // Told after the database commit, so the owner is never alerted about something not saved.
  if (alert.created) {
    await deps.notifier.notify({
      clientId: input.clientId,
      kind: alertSpec.kind,
      message: alertSpec.message(detail),
    });
  }
  log.error(
    { conversationId: input.conversationId, cause: input.cause, noticeQueued },
    "AI could not reply",
  );
  return {
    action: "holding_notice",
    noticeQueued,
    alertRaised: alert.created,
    retry: input.cause !== "cost_ceiling",
  };
}
