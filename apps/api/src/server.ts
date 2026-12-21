import { serve } from "@hono/node-server";
import { createLogger, initSentry } from "@app/core";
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
const app = createApp({
  // The owner dashboard. The login cookie is HTTPS-only in production.
  owner: {
    db,
    secureCookies: env.NODE_ENV === "production",
    // Replies typed on the dashboard go out through the same send queue as the assistant's.
    enqueueOutbound: (job) => enqueueOutbound(queue, job),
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
