import { baseEnvSchema, loadEnvWith } from "@app/core";
import { z } from "zod";

const workerEnvSchema = baseEnvSchema
  .extend({
    // fake: log replies instead of sending. cloud: send through Meta's Cloud API.
    WHATSAPP_MODE: z.enum(["fake", "cloud"]).default("fake"),
    WHATSAPP_ACCESS_TOKEN: z.string().optional(),
  })
  .refine((e) => e.WHATSAPP_MODE !== "cloud" || !!e.WHATSAPP_ACCESS_TOKEN, {
    message: "WHATSAPP_ACCESS_TOKEN is required when WHATSAPP_MODE=cloud",
    path: ["WHATSAPP_ACCESS_TOKEN"],
  });

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function loadWorkerEnv(source?: Record<string, string | undefined>): WorkerEnv {
  return loadEnvWith(workerEnvSchema, source);
}
