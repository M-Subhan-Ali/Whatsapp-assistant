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
  })
  .refine((e) => e.WHATSAPP_MODE !== "cloud" || !!e.WHATSAPP_ACCESS_TOKEN || !!e.ENCRYPTION_KEY, {
    message: "cloud mode needs ENCRYPTION_KEY (stored tokens) or WHATSAPP_ACCESS_TOKEN",
    path: ["ENCRYPTION_KEY"],
  });

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function loadWorkerEnv(source?: Record<string, string | undefined>): WorkerEnv {
  return loadEnvWith(workerEnvSchema, source);
}
