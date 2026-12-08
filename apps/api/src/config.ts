import { baseEnvSchema, loadEnvWith } from "@app/core";
import { z } from "zod";

const apiEnvSchema = baseEnvSchema.extend({
  WHATSAPP_VERIFY_TOKEN: z.string().min(8),
  WHATSAPP_APP_SECRET: z.string().min(8),
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export function loadApiEnv(source?: Record<string, string | undefined>): ApiEnv {
  return loadEnvWith(apiEnvSchema, source);
}
