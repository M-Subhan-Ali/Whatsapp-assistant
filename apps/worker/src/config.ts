import { baseEnvSchema, loadEnvWith, parseWaRateCard, type WaRateCard } from "@app/core";
import { z } from "zod";

const workerEnvSchema = baseEnvSchema
  .extend({
    // fake: log replies instead of sending. cloud: send through Meta's Cloud API.
    WHATSAPP_MODE: z.enum(["fake", "cloud"]).default("fake"),
    // Default token (dev/test number). Per-number tokens in the database take priority.
    WHATSAPP_ACCESS_TOKEN: z.string().optional(),
    // Decrypts tokens stored in phone_numbers. Generate with: pnpm --filter @app/worker gen-key
    ENCRYPTION_KEY: z.string().optional(),
    // The AI model, as "provider/model" (see the AI SDK gateway). Leave empty to run without AI:
    // the worker then only echoes messages. The gateway key is read from AI_GATEWAY_API_KEY.
    AI_MODEL: z.string().optional(),
    // Used if the main model fails.
    AI_FALLBACK_MODEL: z.string().optional(),
    // US dollars per million tokens, for the daily cost ceiling. Both or neither.
    AI_INPUT_USD_PER_MTOK: z.string().optional(),
    AI_OUTPUT_USD_PER_MTOK: z.string().optional(),
    // Speech-to-text for voice notes, through any OpenAI-style transcription service.
    // All three or none. Leave empty and voice notes get a "please type" reply.
    STT_BASE_URL: z.string().optional(), // e.g. https://api.openai.com/v1
    STT_API_KEY: z.string().optional(),
    STT_MODEL: z.string().optional(), // e.g. whisper-1
    STT_PROVIDER: z.string().optional(), // a name for logs and cost reports
    // What the service charges per minute of audio, in US dollars, for the daily cost ceiling.
    STT_USD_PER_MINUTE: z.string().optional(),
    // What WhatsApp charges per message, by Meta pricing category, as JSON in US dollars, from
    // Meta's current rate card, like {"utility": 0.0053}. Leave empty until you have it: billable
    // messages are still counted, with the price shown as unknown.
    WHATSAPP_RATES_USD: z.string().optional(),
  })
  .refine((e) => e.WHATSAPP_MODE !== "cloud" || !!e.WHATSAPP_ACCESS_TOKEN || !!e.ENCRYPTION_KEY, {
    message: "cloud mode needs ENCRYPTION_KEY (stored tokens) or WHATSAPP_ACCESS_TOKEN",
    path: ["ENCRYPTION_KEY"],
  });

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function loadWorkerEnv(source?: Record<string, string | undefined>): WorkerEnv {
  return loadEnvWith(workerEnvSchema, source);
}

export type AiConfig = {
  model: string;
  fallbackModel?: string;
  pricing?: { inputUsdPerMTok: number; outputUsdPerMTok: number };
};

/** The AI settings, or null when no model is configured (echo mode). Throws on bad prices. */
export function resolveAiConfig(env: WorkerEnv): AiConfig | null {
  const model = env.AI_MODEL?.trim();
  if (!model) return null;

  const input = env.AI_INPUT_USD_PER_MTOK?.trim();
  const output = env.AI_OUTPUT_USD_PER_MTOK?.trim();
  if (!input !== !output) {
    throw new Error("Set both AI_INPUT_USD_PER_MTOK and AI_OUTPUT_USD_PER_MTOK, or neither");
  }
  let pricing: AiConfig["pricing"];
  if (input && output) {
    const [inputUsdPerMTok, outputUsdPerMTok] = [Number(input), Number(output)];
    if (!(inputUsdPerMTok > 0) || !(outputUsdPerMTok > 0)) {
      throw new Error("AI_INPUT_USD_PER_MTOK and AI_OUTPUT_USD_PER_MTOK must be positive numbers");
    }
    pricing = { inputUsdPerMTok, outputUsdPerMTok };
  }
  return { model, fallbackModel: env.AI_FALLBACK_MODEL?.trim() || undefined, pricing };
}

export type SpeechConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  provider: string;
  /** Price per minute of audio in US dollars. Unset means the cautious default is used. */
  usdPerMinute?: number;
};

/** The speech-to-text settings, or null when none are set. Throws if only some are. */
/** What WhatsApp charges per message by category, or null while no rates are set. Throws on a typo. */
export function resolveWaRateCard(env: WorkerEnv): WaRateCard | null {
  return parseWaRateCard(env.WHATSAPP_RATES_USD);
}

export function resolveSpeechConfig(env: WorkerEnv): SpeechConfig | null {
  const baseUrl = env.STT_BASE_URL?.trim();
  const apiKey = env.STT_API_KEY?.trim();
  const model = env.STT_MODEL?.trim();
  if (!baseUrl && !apiKey && !model) return null;
  if (!baseUrl || !apiKey || !model) {
    throw new Error("Set STT_BASE_URL, STT_API_KEY and STT_MODEL together, or none of them");
  }
  if (!baseUrl.startsWith("https://")) {
    throw new Error("STT_BASE_URL must start with https:// so the key is never sent in the clear");
  }
  const price = env.STT_USD_PER_MINUTE?.trim();
  const usdPerMinute = price ? Number(price) : undefined;
  if (usdPerMinute !== undefined && !(usdPerMinute > 0)) {
    throw new Error("STT_USD_PER_MINUTE must be a positive number");
  }
  return {
    baseUrl,
    apiKey,
    model,
    provider: env.STT_PROVIDER?.trim() || "speech-to-text",
    usdPerMinute,
  };
}
