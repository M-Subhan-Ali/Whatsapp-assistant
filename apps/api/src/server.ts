import { serve } from "@hono/node-server";
import {
  CloudApiMetaOnboardingClient,
  CloudApiWhatsAppClient,
  FakeMetaOnboardingClient,
  FakeWhatsAppClient,
  createLogger,
  createSecretBox,
  initSentry,
} from "@app/core";
import {
  createDb,
  createQueue,
  enqueueOutbound,
  enqueueStatus,
  findTenantByWaPhoneNumberId,
} from "@app/db";
import { ingestInbound, queueEnqueue } from "./ingest.ts";
import { createApp } from "./app.ts";
import { loadApiEnv } from "./config.ts";

const env = loadApiEnv();
const log = createLogger({ service: "api", level: env.LOG_LEVEL });
initSentry({ service: "api", dsn: env.SENTRY_DSN, environment: env.NODE_ENV });

const { db } = createDb(env.DATABASE_URL);
const queue = await createQueue(env.DATABASE_URL);
const enqueue = queueEnqueue(queue);

// Connecting a business's own WhatsApp number from the dashboard. It needs the encryption key (to
// store the number's token). The "Connect with Meta" button shows only with a real Meta app.
const cloud = env.WHATSAPP_MODE === "cloud";
const whatsappSetup = env.ENCRYPTION_KEY
  ? {
      signup:
        cloud && env.META_APP_ID && env.META_ES_CONFIG_ID
          ? {
              appId: env.META_APP_ID,
              configId: env.META_ES_CONFIG_ID,
              apiVersion: env.META_API_VERSION,
            }
          : undefined,
      connect: {
        db,
        log,
        secretBox: createSecretBox(env.ENCRYPTION_KEY),
        meta:
          cloud && env.META_APP_ID
            ? new CloudApiMetaOnboardingClient({
                appId: env.META_APP_ID,
                appSecret: env.WHATSAPP_APP_SECRET,
                apiVersion: env.META_API_VERSION,
              })
            : new FakeMetaOnboardingClient(),
        whatsapp: cloud ? new CloudApiWhatsAppClient({}) : new FakeWhatsAppClient(),
      },
    }
  : undefined;

const app = createApp({
  // The owner dashboard. The login cookie is HTTPS-only in production.
  owner: {
    db,
    secureCookies: env.NODE_ENV === "production",
    // Replies typed on the dashboard go out through the same send queue as the assistant's.
    enqueueOutbound: (job) => enqueueOutbound(queue, job),
    whatsappSetup,
  },
  // The platform admin site. It reads usage and health only, never messages or orders.
  admin: { db, secureCookies: env.NODE_ENV === "production" },
  log,
  ingest: (tenant, messages) => ingestInbound(db, enqueue, tenant, messages),
  ingestStatuses: async (tenant, updates) => {
    for (const u of updates) await enqueueStatus(queue, { clientId: tenant.clientId, ...u });
  },
  resolveTenant: (waPhoneNumberId) => findTenantByWaPhoneNumberId(db, waPhoneNumberId),
  verifyToken: env.WHATSAPP_VERIFY_TOKEN,
  appSecret: env.WHATSAPP_APP_SECRET,
});
serve({ fetch: app.fetch, port: env.PORT }, (info) =>
  log.info({ port: info.port }, "api listening"),
);
