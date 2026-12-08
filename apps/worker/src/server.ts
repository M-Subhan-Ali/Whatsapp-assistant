import {
  CloudApiWhatsAppClient,
  FakeWhatsAppClient,
  captureError,
  createLogger,
  initSentry,
} from "@app/core";
import { INBOUND_QUEUE, createDb, createQueue } from "@app/db";
import type { InboundJob } from "@app/db";
import { loadWorkerEnv } from "./config.ts";
import { handleInbound } from "./handler.ts";

const env = loadWorkerEnv();
const log = createLogger({ service: "worker", level: env.LOG_LEVEL });
initSentry({ service: "worker", dsn: env.SENTRY_DSN, environment: env.NODE_ENV });

const { db, sql } = createDb(env.DATABASE_URL);
const whatsapp =
  env.WHATSAPP_MODE === "cloud"
    ? new CloudApiWhatsAppClient({ accessToken: env.WHATSAPP_ACCESS_TOKEN! })
    : new FakeWhatsAppClient();
const queue = await createQueue(env.DATABASE_URL);

await queue.work<InboundJob>(INBOUND_QUEUE, async (jobs) => {
  for (const job of jobs) {
    try {
      await handleInbound({ db, whatsapp, log }, job.data);
    } catch (err) {
      log.error({ err, jobId: job.id }, "inbound job failed");
      captureError(err, { jobId: job.id });
      throw err; // pg-boss retries
    }
  }
});
log.info({ mode: env.WHATSAPP_MODE }, "worker started");

async function shutdown() {
  log.info("worker stopping");
  await queue.stop({ graceful: true });
  await sql.end();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
