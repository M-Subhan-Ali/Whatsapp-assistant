import { baseEnvSchema, loadEnvWith } from "@app/core";
import { z } from "zod";

const apiEnvSchema = baseEnvSchema.extend({
  WHATSAPP_VERIFY_TOKEN: z.string().min(8),
  WHATSAPP_APP_SECRET: z.string().min(8),
  // fake: nothing is sent to Meta. cloud: connect numbers and send through Meta's Cloud API.
  WHATSAPP_MODE: z.enum(["fake", "cloud"]).default("fake"),
  // Encrypts the access tokens stored for each business's number (the same key the worker uses).
  ENCRYPTION_KEY: z.string().optional(),
  // The Meta app and its Embedded Signup configuration, for the "Connect with Meta" button on the
  // WhatsApp settings page. Neither is a secret (the app secret is WHATSAPP_APP_SECRET). Leave
  // them empty and the button is not shown.
  META_APP_ID: z.string().optional(),
  META_ES_CONFIG_ID: z.string().optional(),
  META_API_VERSION: z.string().default("v21.0"),
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export function loadApiEnv(source?: Record<string, string | undefined>): ApiEnv {
  return loadEnvWith(apiEnvSchema, source);
}
