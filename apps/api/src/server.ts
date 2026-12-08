import { serve } from "@hono/node-server";
import { createLogger, initSentry } from "@app/core";
import { createDb, findTenantByWaPhoneNumberId } from "@app/db";
import { createApp } from "./app.ts";
import { loadApiEnv } from "./config.ts";

const env = loadApiEnv();
const log = createLogger({ service: "api", level: env.LOG_LEVEL });
initSentry({ service: "api", dsn: env.SENTRY_DSN, environment: env.NODE_ENV });

const { db } = createDb(env.DATABASE_URL);
const app = createApp({
  log,
  resolveTenant: (waPhoneNumberId) => findTenantByWaPhoneNumberId(db, waPhoneNumberId),
  verifyToken: env.WHATSAPP_VERIFY_TOKEN,
  appSecret: env.WHATSAPP_APP_SECRET,
});
serve({ fetch: app.fetch, port: env.PORT }, (info) =>
  log.info({ port: info.port }, "api listening"),
);
