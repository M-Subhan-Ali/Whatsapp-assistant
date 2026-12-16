import { baseEnvSchema, loadEnvWith } from "@app/core";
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
