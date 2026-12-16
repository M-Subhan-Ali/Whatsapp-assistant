import {
  generateText,
  isStepCount,
  type LanguageModel,
  type SystemModelMessage,
  type ToolSet,
} from "ai";

export type AiTurnInput = {
  model: LanguageModel;
  /** Used when the main model errors (outage, rate limit, bad response). */
  fallbackModel?: LanguageModel;
  /** Cached part of the prompt, same for every turn of a client. */
  staticBlock: string;
  /** Per-turn part: time, state, draft. */
  dynamicBlock: string;
  /** Recent chat. Must end with the customer's latest message. */
  history: { role: "user" | "assistant"; content: string }[];
  tools?: ToolSet;
  /** Hard cap on model calls in one turn, so a confused model cannot loop and burn money. */
  maxSteps?: number;
  abortSignal?: AbortSignal;
};

export type AiTurnResult =
  | {
      ok: true;
      text: string;
      usedFallback: boolean;
      steps: number;
      usage: { inputTokens: number; outputTokens: number };
      /** Everything the tools returned this turn, as text. Used to check quoted prices. */
      toolOutputs: string;
    }
  | {
      ok: false;
      reason: "model_error" | "step_limit" | "empty_reply";
      error?: unknown;
      usedFallback: boolean;
    };

const DEFAULT_MAX_STEPS = 6;

/** System text goes through `instructions`: cached static part first, then the per-turn part. */
function buildInstructions(input: AiTurnInput): SystemModelMessage[] {
  return [
    {
      role: "system",
      content: input.staticBlock,
      // Marks the end of the cacheable prefix. Providers that do not support it ignore it.
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    },
    { role: "system", content: input.dynamicBlock },
  ];
}

async function attempt(
  model: LanguageModel,
  input: AiTurnInput,
  usedFallback: boolean,
): Promise<AiTurnResult> {
  const result = await generateText({
    model,
    instructions: buildInstructions(input),
    messages: input.history,
    tools: input.tools,
    stopWhen: isStepCount(input.maxSteps ?? DEFAULT_MAX_STEPS),
    abortSignal: input.abortSignal,
    // One quick retry inside the SDK; the fallback model is the real safety net.
    maxRetries: 1,
  });

  const text = result.text.trim();
  if (result.stoppedBy === "stop-condition" && !text) {
    return { ok: false, reason: "step_limit", usedFallback };
  }
  if (!text) return { ok: false, reason: "empty_reply", usedFallback };

  return {
    ok: true,
    text,
    usedFallback,
    steps: result.steps.length,
    toolOutputs: JSON.stringify(result.steps.flatMap((s) => s.toolResults.map((r) => r.output))),
    usage: {
      inputTokens: result.usage.inputTokens ?? 0,
      outputTokens: result.usage.outputTokens ?? 0,
    },
  };
}

/**
 * Runs one AI turn: the model may call tools in a loop (capped), then answers.
 * If the main model throws, the fallback model gets one go. Never throws for model
 * failures; the caller decides what to do (hand off, "we'll reply soon", alert).
 */
export async function runAiTurn(input: AiTurnInput): Promise<AiTurnResult> {
  try {
    const first = await attempt(input.model, input, false);
    if (first.ok || !input.fallbackModel) return first;
  } catch (error) {
    if (!input.fallbackModel)
      return { ok: false, reason: "model_error", error, usedFallback: false };
  }

  try {
    return await attempt(input.fallbackModel, input, true);
  } catch (error) {
    return { ok: false, reason: "model_error", error, usedFallback: true };
  }
}
