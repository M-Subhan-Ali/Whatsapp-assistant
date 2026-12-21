import {
  CloudApiWhatsAppClient,
  FakeWhatsAppClient,
  OpenAiStyleSpeechToText,
  createSecretBox,
  captureError,
  createLogger,
  initSentry,
} from "@app/core";
import {
  INBOUND_QUEUE,
  OUTBOUND_QUEUE,
  STATUS_QUEUE,
  createDb,
  createQueue,
  enqueueOutbound,
} from "@app/db";
import type { InboundJob, OutboundJob, StatusJob } from "@app/db";
import {
  loadWorkerEnv,
  resolveAiConfig,
  resolveSpeechConfig,
  resolveWaRateCard,
} from "./config.ts";
import { handleInbound } from "./handler.ts";
import { sendOutbound } from "./send.ts";
import { queueDueDailySummaries } from "@app/db";
import { queueBookingReminders, sendDueBookingReminders } from "./booking-reminders.ts";
import { sendDueOwnerAlerts } from "./owner-alerts.ts";
import { handleStatus } from "./status.ts";

const env = loadWorkerEnv();
const log = createLogger({ service: "worker", level: env.LOG_LEVEL });
initSentry({ service: "worker", dsn: env.SENTRY_DSN, environment: env.NODE_ENV });

const { db, sql } = createDb(env.DATABASE_URL);
const whatsapp =
  env.WHATSAPP_MODE === "cloud"
    ? new CloudApiWhatsAppClient({ accessToken: env.WHATSAPP_ACCESS_TOKEN || undefined })
    : new FakeWhatsAppClient();
const secretBox = env.ENCRYPTION_KEY ? createSecretBox(env.ENCRYPTION_KEY) : undefined;
const queue = await createQueue(env.DATABASE_URL);

const aiConfig = resolveAiConfig(env);
const speechConfig = resolveSpeechConfig(env);
const waRateCard = resolveWaRateCard(env);
const inboundDeps = {
  db,
  log,
  enqueueOutbound: (job: OutboundJob) => enqueueOutbound(queue, job),
  // Without AI_MODEL the worker only echoes messages (development, no API key yet).
  ai: aiConfig ?? undefined,
  // Without STT_* settings, voice notes get a "please type" reply.
  voice: speechConfig
    ? {
        whatsapp,
        secretBox,
        speech: new OpenAiStyleSpeechToText(speechConfig),
        usdPerMinute: speechConfig.usdPerMinute,
      }
    : undefined,
};

await queue.work<InboundJob>(INBOUND_QUEUE, async (jobs) => {
  for (const job of jobs) {
    try {
      await handleInbound(inboundDeps, job.data);
    } catch (err) {
      log.error({ err, jobId: job.id }, "inbound job failed");
      captureError(err, { jobId: job.id });
      throw err; // pg-boss retries
    }
  }
});
await queue.work<OutboundJob, void, { includeMetadata: true }>(
  OUTBOUND_QUEUE,
  { includeMetadata: true },
  async (jobs) => {
    for (const job of jobs) {
      try {
        await sendOutbound({ db, whatsapp, log, secretBox }, job.data, {
          finalAttempt: job.retryCount >= job.retryLimit,
        });
      } catch (err) {
        captureError(err, { jobId: job.id });
        throw err; // pg-boss retries
      }
    }
  },
);
await queue.work<StatusJob, void, { includeMetadata: true }>(
  STATUS_QUEUE,
  { includeMetadata: true },
  async (jobs) => {
    for (const job of jobs) {
      await handleStatus({ db, log, rateCard: waRateCard }, job.data, {
        finalAttempt: job.retryCount >= job.retryLimit,
      });
    }
  },
);

// Owner alerts (new orders, handoffs) are rows in the database; look for due ones every few seconds.
const ALERT_POLL_MS = 5_000;
let sendingAlerts = false;
async function pollOwnerAlerts() {
  if (sendingAlerts) return; // the last round is still running
  sendingAlerts = true;
  try {
    await sendDueOwnerAlerts({ db, whatsapp, log, secretBox });
  } catch (err) {
    log.error({ err }, "owner alert round failed");
    captureError(err);
  } finally {
    sendingAlerts = false;
  }
}
const alertTimer = setInterval(() => void pollOwnerAlerts(), ALERT_POLL_MS);

// Once a minute, queue the daily summary for any business whose evening has arrived. Each gets
// one per local day, however often this runs (see queueDueDailySummaries).
const SUMMARY_CHECK_MS = 60_000;
async function scheduleDailySummaries() {
  try {
    const queued = await queueDueDailySummaries(db, { now: new Date() });
    if (queued > 0) log.info({ queued }, "daily summaries queued");
  } catch (err) {
    log.error({ err }, "scheduling daily summaries failed");
    captureError(err);
  }
}
void scheduleDailySummaries();
const summaryTimer = setInterval(() => void scheduleDailySummaries(), SUMMARY_CHECK_MS);

// Once a minute, queue reminders for confirmed bookings that have come within a few hours, then
// send whatever is due (including retries). Each booking is reminded once (see queueBookingReminders).
const REMINDER_CHECK_MS = 60_000;
let sendingReminders = false;
async function runBookingReminders() {
  if (sendingReminders) return; // the last round is still running
  sendingReminders = true;
  try {
    const queued = await queueBookingReminders({ db });
    if (queued > 0) log.info({ queued }, "booking reminders queued");
    await sendDueBookingReminders({ db, whatsapp, log, secretBox });
  } catch (err) {
    log.error({ err }, "booking reminder round failed");
    captureError(err);
  } finally {
    sendingReminders = false;
  }
}
void runBookingReminders();
const reminderTimer = setInterval(() => void runBookingReminders(), REMINDER_CHECK_MS);

log.info(
  {
    mode: env.WHATSAPP_MODE,
    ai: aiConfig ? aiConfig.model : "off (echo mode)",
    voice: speechConfig ? speechConfig.provider : "off",
    waRates: waRateCard
      ? Object.keys(waRateCard).join(", ")
      : "not set (billable messages counted, price unknown)",
  },
  "worker started",
);

async function shutdown() {
  log.info("worker stopping");
  clearInterval(alertTimer);
  clearInterval(summaryTimer);
  clearInterval(reminderTimer);
  await queue.stop({ graceful: true });
  await sql.end();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
