import {
  BOOKING_REMINDER_TEMPLATES,
  REMINDER_LEAD_MINUTES,
  REMINDER_MIN_BOOKED_AHEAD_MINUTES,
  WhatsAppSendError,
  cleanTemplateParam,
  isWithinServiceWindow,
  pickAlertLanguage,
  reminderWhen,
  renderAlertTemplate,
} from "@app/core";
import type { Logger, SecretBox, WhatsAppClient } from "@app/core";
import {
  MAX_REMINDER_ATTEMPTS,
  listDueBookingReminders,
  loadReminderFacts,
  lockBookingReminder,
  markReminderFailed,
  markReminderSent,
  markReminderSkipped,
  queueDueBookingReminders,
  withTenant,
} from "@app/db";
import type { Db, DueReminder } from "@app/db";

export type BookingReminderDeps = {
  db: Db;
  whatsapp: WhatsAppClient;
  log: Logger;
  secretBox?: SecretBox;
  now?: () => Date;
};

export type ReminderOutcome = "sent" | "skipped" | "failed" | "retry" | "busy";

/** Wait before the next try after a failed send: 30 s, 1 min, 2 min, 4 min... */
const retryDelayMs = (attempts: number) => 30_000 * 2 ** attempts;

/** Queues a reminder for every confirmed booking that has just come within reach of one. */
export function queueBookingReminders(deps: Pick<BookingReminderDeps, "db" | "now">) {
  return queueDueBookingReminders(deps.db, {
    now: deps.now?.() ?? new Date(),
    leadMinutes: REMINDER_LEAD_MINUTES,
    minBookedAheadMinutes: REMINDER_MIN_BOOKED_AHEAD_MINUTES,
  });
}

/** Sends every reminder that is due. Each is handled in its own transaction for its own business. */
export async function sendDueBookingReminders(
  deps: BookingReminderDeps,
  opts: { limit?: number } = {},
): Promise<Record<ReminderOutcome, number>> {
  const now = deps.now?.() ?? new Date();
  const totals: Record<ReminderOutcome, number> = {
    sent: 0,
    skipped: 0,
    failed: 0,
    retry: 0,
    busy: 0,
  };
  for (const item of await listDueBookingReminders(deps.db, { now, limit: opts.limit })) {
    try {
      totals[await sendBookingReminder(deps, item)] += 1;
    } catch (err) {
      // Something unexpected (a database hiccup): the row stays pending and is picked up again.
      deps.log.error({ err, reminderId: item.id }, "booking reminder could not be processed");
    }
  }
  return totals;
}

/**
 * Sends one reminder to the customer.
 *
 * - Only for a booking that is still confirmed and has not started; a cancelled or past one is
 *   skipped, so nobody is reminded of something that no longer applies.
 * - Within 24 hours of the customer's last message it goes as a plain message; otherwise as the
 *   approved template. Either way the words are the same.
 * - A failed send is retried later with growing waits, up to MAX_REMINDER_ATTEMPTS, unless
 *   WhatsApp refused it for good.
 */
export async function sendBookingReminder(
  deps: BookingReminderDeps,
  item: DueReminder,
): Promise<ReminderOutcome> {
  const { db, whatsapp, log } = deps;
  const now = deps.now?.() ?? new Date();

  return withTenant(db, item.clientId, async (tx): Promise<ReminderOutcome> => {
    const reminder = await lockBookingReminder(tx, item.id);
    if (!reminder) return "busy";

    const facts = await loadReminderFacts(tx, reminder.bookingId);
    if (!facts) {
      await markReminderSkipped(tx, reminder.id, "not_found");
      return "skipped";
    }
    if (facts.status !== "confirmed") {
      await markReminderSkipped(tx, reminder.id, `booking_${facts.status}`);
      return "skipped";
    }
    if (facts.startsAt <= now) {
      await markReminderSkipped(tx, reminder.id, "already_started");
      return "skipped";
    }

    let accessToken: string | undefined;
    if (facts.connection.accessTokenEncrypted) {
      try {
        if (!deps.secretBox) throw new Error("ENCRYPTION_KEY is not configured");
        accessToken = deps.secretBox.decrypt(
          facts.connection.accessTokenEncrypted,
          facts.connection.waPhoneNumberId,
        );
      } catch (err) {
        log.error({ err, reminderId: reminder.id }, "cannot decrypt access token");
        await markReminderFailed(tx, reminder.id, { error: "token_unreadable", retryAt: null });
        return "failed";
      }
    }

    const template = BOOKING_REMINDER_TEMPLATES[pickAlertLanguage(facts.defaultLanguage)];
    const params = [
      cleanTemplateParam(facts.businessName),
      cleanTemplateParam(facts.serviceName ?? "appointment"),
      cleanTemplateParam(reminderWhen(facts.startsAt, facts.timeZone)),
    ];
    const target = {
      waPhoneNumberId: facts.connection.waPhoneNumberId,
      to: facts.customerWaId,
      accessToken,
    };
    const windowOpen = isWithinServiceWindow(facts.lastInboundAt, now);

    try {
      if (windowOpen) {
        await whatsapp.sendText({ ...target, text: renderAlertTemplate(template, params) });
      } else {
        await whatsapp.sendTemplate({
          ...target,
          name: template.name,
          language: template.language,
          params,
        });
      }
    } catch (err) {
      const refusedForGood = err instanceof WhatsAppSendError && !err.retryable;
      const attempt = reminder.attempts + 1;
      const giveUp = refusedForGood || attempt >= MAX_REMINDER_ATTEMPTS;
      log.warn({ err, reminderId: reminder.id, attempt }, "booking reminder send failed");
      await markReminderFailed(tx, reminder.id, {
        error: err instanceof Error ? err.message : String(err),
        retryAt: giveUp ? null : new Date(now.getTime() + retryDelayMs(reminder.attempts)),
      });
      return giveUp ? "failed" : "retry";
    }

    await markReminderSent(tx, reminder.id, windowOpen ? "text" : "template", now);
    return "sent";
  });
}
