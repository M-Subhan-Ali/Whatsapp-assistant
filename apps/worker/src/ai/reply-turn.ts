import {
  buildPrompt,
  centsToMicros,
  minutesSinceLocalMidnight,
  offersBookings,
  DEFAULT_PRICING,
  splitCostMicros,
  textOnlyNotice,
  type ChatMessage,
  type Logger,
  type ModelPricing,
} from "@app/core";
import {
  evaluateTurnLimits,
  getClientProfile,
  getConversationSnapshot,
  listHeldForChat,
  listKnowledge,
  lockPendingForCommit,
  queueOutboundMessage,
  raiseAlert,
  recordLlmUsage,
  withTenant,
  type ConversationSnapshot,
  type Db,
  type OutboundJob,
  type PendingMessage,
  type TurnLimits,
  type Tx,
} from "@app/db";
import type { LanguageModel } from "ai";
import type { AlertNotifier } from "../alerts.ts";
import { customerWords } from "../reply.ts";
import { loadBusinessHours } from "./business-hours.ts";
import { handleAiFailure, type AiFailureCause } from "./failure.ts";
import { collectKnownAmounts, runGuardedTurn } from "./guarded-turn.ts";
import { createHandoffTools, withToolErrorHandoff } from "./handoff-tools.ts";
import { createBookingTools } from "./booking-tools.ts";
import { createOrderTools } from "./order-tools.ts";
import { buildOutgoing, createPresentation, pickLanguage } from "./presentation.ts";

export type AiDeps = {
  model: LanguageModel;
  fallbackModel?: LanguageModel;
  /** Used to price each turn for the daily cost ceiling. */
  pricing?: ModelPricing;
  limits?: TurnLimits;
};

export type TurnDeps = {
  db: Db;
  log: Logger;
  enqueueOutbound: (job: OutboundJob) => Promise<unknown>;
  notifier: AlertNotifier;
  ai: AiDeps;
  now: () => Date;
};

type ClientProfile = Awaited<ReturnType<typeof getClientProfile>>;

export type ReadyTurn = {
  clientId: string;
  conversationId: string;
  client: ClientProfile;
  knowledge: Awaited<ReturnType<typeof listKnowledge>>;
  snapshot: ConversationSnapshot;
  /** The customer messages this turn is answering. */
  pendingIds: string[];
  /** What the customer said, only used to pick the language of buttons and notices. */
  customerText: string;
};

export type PreparedTurn =
  | { kind: "ready"; turn: ReadyTurn }
  | { kind: "done"; outcome: string }
  | {
      kind: "failure";
      cause: Extract<AiFailureCause, "turn_cap" | "cost_ceiling">;
      clientId: string;
      conversationId: string;
      customerText: string;
      defaultLanguage: string;
    };

/**
 * Step 1, inside the short transaction that already holds the chat: the cheap checks that
 * come before any AI is paid for, and loading what the AI will need. Nothing slow happens here.
 */
export async function prepareAiTurn(
  tx: Tx,
  deps: TurnDeps,
  input: { clientId: string; conversationId: string; pending: PendingMessage[] },
): Promise<PreparedTurn> {
  const { clientId, conversationId } = input;
  const client = await getClientProfile(tx, clientId);
  if (client.status !== "active") return { kind: "done", outcome: "client_paused" };

  const words = customerWords(input.pending);
  const customerText = words.join("\n");

  // A voice note or photo gives the AI nothing to read yet. Say so, plainly.
  if (words.length === 0) {
    const messageId = await queueOutboundMessage(tx, {
      clientId,
      conversationId,
      body: textOnlyNotice(client.defaultLanguage),
    });
    await deps.enqueueOutbound({ clientId, messageId });
    return { kind: "done", outcome: "text_only_notice" };
  }

  const decision = await evaluateTurnLimits(tx, {
    clientId,
    conversationId,
    timeZone: client.timezone,
    ceilingMicros:
      client.dailyCostCeilingMinor == null ? null : centsToMicros(client.dailyCostCeilingMinor),
    now: deps.now(),
    limits: deps.ai.limits,
  });
  if (decision.action === "drop") return { kind: "done", outcome: `dropped:${decision.reason}` };
  if (decision.action === "handoff" || decision.action === "pause") {
    return {
      kind: "failure",
      cause: decision.action === "handoff" ? "turn_cap" : "cost_ceiling",
      clientId,
      conversationId,
      customerText,
      defaultLanguage: client.defaultLanguage,
    };
  }

  if (decision.action === "allow" && decision.nearCeiling) {
    await warnNearCeiling(tx, deps, {
      clientId,
      conversationId,
      timeZone: client.timezone,
      ...decision.nearCeiling,
    });
  }

  return {
    kind: "ready",
    turn: {
      clientId,
      conversationId,
      client,
      knowledge: await listKnowledge(tx),
      snapshot: await getConversationSnapshot(tx, conversationId),
      pendingIds: input.pending.map((m) => m.id),
      customerText,
    },
  };
}

/**
 * The business has used most of its daily AI limit. Nothing is refused: the customer is answered
 * as usual. The warning is raised once per business day (the alert's "do not repeat" window runs
 * from local midnight) and goes to whoever runs the platform through the alert notifier, so the
 * limit can be raised, or the cause looked into, before the assistant is paused.
 */
async function warnNearCeiling(
  tx: Tx,
  deps: TurnDeps,
  input: {
    clientId: string;
    conversationId: string;
    timeZone: string;
    spentMicros: number;
    ceilingMicros: number;
  },
): Promise<void> {
  const now = deps.now();
  const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
  const percent = Math.floor((input.spentMicros / input.ceilingMicros) * 100);
  const message =
    `This business has used ${percent}% of its daily AI limit ` +
    `(${dollars(input.spentMicros)} of ${dollars(input.ceilingMicros)}). At 100% the assistant ` +
    `sends "we will reply soon" notices until midnight, business time.`;
  const alert = await raiseAlert(tx, {
    clientId: input.clientId,
    conversationId: input.conversationId,
    kind: "cost_warning",
    message,
    now,
    dedupeMinutes: minutesSinceLocalMidnight(now, input.timeZone),
  });
  if (alert.created) {
    await deps.notifier.notify({ clientId: input.clientId, kind: "cost_warning", message });
  }
}

/** Models expect turns to alternate; a burst of customer messages becomes one turn. */
export function mergeTurns(history: ChatMessage[]): ChatMessage[] {
  const merged: ChatMessage[] = [];
  for (const message of history) {
    const last = merged.at(-1);
    if (last && last.role === message.role) last.content += `\n${message.content}`;
    else merged.push({ ...message });
  }
  return merged;
}

const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

/**
 * Step 2, with no database lock held while the model thinks: run the guarded AI turn, then
 * lock the chat briefly to queue the reply, unless the customer wrote again meanwhile (the newer
 * message's job will answer everything together) or the owner took the chat over.
 */
export async function runAndCommitTurn(deps: TurnDeps, turn: ReadyTurn): Promise<string> {
  const { db, log } = deps;
  const { clientId, conversationId, client } = turn;
  const now = deps.now();
  const pricing = deps.ai.pricing ?? DEFAULT_PRICING;

  const hours = await loadBusinessHours(db, client, now);
  // Bookings held for this customer, so the model knows a "yes" now means confirm_booking.
  const heldBookings = offersBookings(turn.knowledge)
    ? (await withTenant(db, clientId, (tx) => listHeldForChat(tx, conversationId))).map((b) => ({
        id: b.id,
        serviceName: b.serviceName,
        startsAt: b.startsAt,
      }))
    : [];
  const prompt = buildPrompt({
    client,
    knowledge: turn.knowledge,
    state: turn.snapshot.state,
    orderDraft: turn.snapshot.orderDraft as { items?: [] },
    history: turn.snapshot.history.map((m) => ({
      role: m.direction === "inbound" ? "customer" : "assistant",
      text: m.viaVoice ? `[voice note] ${m.body}` : m.body,
    })),
    now,
    openStatus: hours.openStatus ?? undefined,
    afterHoursMode: hours.afterHoursMode,
    voiceTurn: turn.snapshot.history.at(-1)?.viaVoice === true,
    heldBookings,
  });

  const flags = { handedOff: false };
  const onHandoff = () => {
    flags.handedOff = true;
  };
  const presentation = createPresentation();
  const target = { db, clientId, conversationId };
  const tools = {
    ...withToolErrorHandoff(
      createOrderTools({
        ...target,
        currency: client.currency,
        closedMessage: hours.closedMessage,
        presentation,
      }),
      { ...target, log, onHandoff },
    ),
    ...createHandoffTools({ ...target, onHandoff }),
    // Booking tools only for businesses that have a bookable service, so a restaurant's
    // prompt and tool list are unchanged.
    ...(offersBookings(turn.knowledge)
      ? withToolErrorHandoff(
          createBookingTools({
            ...target,
            currency: client.currency,
            timeZone: client.timezone,
            now: deps.now,
            presentation,
          }),
          { ...target, log, onHandoff },
        )
      : {}),
  };

  const result = await runGuardedTurn({
    model: deps.ai.model,
    fallbackModel: deps.ai.fallbackModel,
    staticBlock: prompt.staticBlock,
    dynamicBlock: prompt.dynamicBlock,
    history: mergeTurns(prompt.history),
    tools,
    knownAmountsMinor: collectKnownAmounts(turn.knowledge),
    handedOffBeforeTurn: false,
  });

  const recordUsage = (tx: Tx, usage: { inputTokens: number; outputTokens: number }) => {
    const cost = splitCostMicros(usage, pricing);
    return recordLlmUsage(tx, { clientId, conversationId, ...usage, ...cost });
  };

  if (result.action === "silent") return "silent";

  if (result.action === "failed") {
    if (result.reason === "guardrail") {
      await withTenant(db, clientId, (tx) => recordUsage(tx, result.usage));
    }
    if ("error" in result && result.error) {
      log.error({ err: result.error, conversationId }, "AI turn failed");
    }
    const outcome = await handleAiFailure(
      { db, log, notifier: deps.notifier, enqueueOutbound: deps.enqueueOutbound, now: deps.now },
      {
        clientId,
        conversationId,
        customerText: turn.customerText,
        defaultLanguage: client.defaultLanguage,
        cause: result.reason,
        detail:
          "error" in result && result.error instanceof Error
            ? result.error.message.slice(0, 120)
            : undefined,
      },
    );
    // Trouble with the provider is worth another try later; the customer already has a notice.
    if (outcome.retry) throw new Error(`AI unavailable (${result.reason}), will retry`);
    return `failed:${result.reason}`;
  }

  return withTenant(db, clientId, async (tx) => {
    await recordUsage(tx, result.usage); // spent either way

    const locked = await lockPendingForCommit(tx, conversationId);
    if (!sameIds(locked.pendingIds, turn.pendingIds)) return "superseded_during_turn";
    if (locked.state === "handed_off" && !flags.handedOff) return "handed_off_during_turn";

    const out = buildOutgoing(result.text, presentation.get(), {
      language: pickLanguage(turn.customerText, client.defaultLanguage),
      currency: client.currency,
    });
    const messageId = await queueOutboundMessage(tx, {
      clientId,
      conversationId,
      body: out.body,
      interactive: out.interactive,
    });
    await deps.enqueueOutbound({ clientId, messageId });
    return "replied";
  });
}
