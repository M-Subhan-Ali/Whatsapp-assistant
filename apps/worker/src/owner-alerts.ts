import {
  HANDOFF_REASON_WORDS,
  OWNER_ALERT_TEMPLATES,
  WhatsAppSendError,
  cleanTemplateParam,
  formatMoney,
  isWithinServiceWindow,
  parseAlertPrefs,
  pickAlertLanguage,
  renderAlertTemplate,
} from "@app/core";
import type { AlertLanguage, Logger, SecretBox, WhatsAppClient } from "@app/core";
import {
  MAX_NOTIFICATION_ATTEMPTS,
  getClientProfile,
  listDueOwnerNotifications,
  loadAlertFacts,
  lockOwnerNotification,
  markNotificationFailed,
  markNotificationSent,
  markNotificationSkipped,
  ownerLastInboundAt,
  withTenant,
} from "@app/db";
import type { AlertFacts, Db, DueNotification } from "@app/db";

export type OwnerAlertDeps = {
  db: Db;
  whatsapp: WhatsAppClient;
  log: Logger;
  secretBox?: SecretBox;
  now?: () => Date;
};

export type AlertOutcome = "sent" | "skipped" | "failed" | "retry" | "busy";

/** Wait before the next try after a failed send: 30 s, 1 min, 2 min, 4 min... */
const retryDelayMs = (attempts: number) => 30_000 * 2 ** attempts;

/**
 * Sends every alert that is due. Called on a short timer by the worker. Each alert is handled in
 * its own transaction for its own business, so one failure never holds up or undoes another.
 */
export async function sendDueOwnerAlerts(
  deps: OwnerAlertDeps,
  opts: { limit?: number } = {},
): Promise<Record<AlertOutcome, number>> {
  const now = deps.now?.() ?? new Date();
  const totals: Record<AlertOutcome, number> = {
    sent: 0,
    skipped: 0,
    failed: 0,
    retry: 0,
    busy: 0,
  };
  const due = await listDueOwnerNotifications(deps.db, { now, limit: opts.limit });
  for (const item of due) {
    try {
      totals[await sendOwnerAlert(deps, item)] += 1;
    } catch (err) {
      // Something unexpected (a database hiccup): the row stays pending and is picked up again.
      deps.log.error({ err, notificationId: item.id }, "owner alert could not be processed");
    }
  }
  return totals;
}

/**
 * Sends one alert to the owner's WhatsApp number.
 *
 * - Respects Settings: nothing is sent if that kind of alert is off or no number is set.
 * - Inside 24 hours of the owner last messaging the business number it goes as a plain message;
 *   otherwise as an approved template. Either way the text is the same.
 * - A failed send is retried later with growing waits, up to MAX_NOTIFICATION_ATTEMPTS, unless
 *   WhatsApp refused it for good.
 */
export async function sendOwnerAlert(
  deps: OwnerAlertDeps,
  item: DueNotification,
): Promise<AlertOutcome> {
  const { db, whatsapp, log } = deps;
  const now = deps.now?.() ?? new Date();

  return withTenant(db, item.clientId, async (tx): Promise<AlertOutcome> => {
    const alert = await lockOwnerNotification(tx, item.id);
    if (!alert) return "busy"; // already handled, or another worker has it

    const client = await getClientProfile(tx, item.clientId);
    const prefs = parseAlertPrefs(client.settings);
    const wanted = {
      new_order: prefs.newOrders,
      handoff: prefs.handoffs,
      daily_summary: prefs.dailySummary,
    }[alert.kind];
    if (!wanted) {
      await markNotificationSkipped(tx, alert.id, "alerts_off");
      return "skipped";
    }
    if (!prefs.phone) {
      await markNotificationSkipped(tx, alert.id, "no_phone");
      return "skipped";
    }

    // A summary covers the day the alert was queued for, even if it is sent after a retry.
    const facts = await loadAlertFacts(tx, alert.kind, alert.refId, {
      timeZone: client.timezone,
      currency: client.currency,
      day: alert.createdAt,
    });
    if (!facts) {
      await markNotificationSkipped(tx, alert.id, "not_found");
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
        log.error({ err, notificationId: alert.id }, "cannot decrypt access token");
        await markNotificationFailed(tx, alert.id, { error: "token_unreadable", retryAt: null });
        return "failed";
      }
    }

    const language = pickAlertLanguage(client.defaultLanguage);
    const { template, params } = describeAlert(facts, language);

    const to = prefs.phone.replace(/\D/g, "");
    const target = { waPhoneNumberId: facts.connection.waPhoneNumberId, to, accessToken };
    const windowOpen = isWithinServiceWindow(await ownerLastInboundAt(tx, to), now);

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
      const attempt = alert.attempts + 1;
      const giveUp = refusedForGood || attempt >= MAX_NOTIFICATION_ATTEMPTS;
      const error = err instanceof Error ? err.message : String(err);
      log.warn({ err, notificationId: alert.id, attempt }, "owner alert send failed");
      await markNotificationFailed(tx, alert.id, {
        error,
        retryAt: giveUp ? null : new Date(now.getTime() + retryDelayMs(alert.attempts)),
      });
      return giveUp ? "failed" : "retry";
    }

    await markNotificationSent(tx, alert.id, windowOpen ? "text" : "template", now);
    return "sent";
  });
}

/** The template and its values for an alert: the one place that decides what each kind says. */
function describeAlert(facts: AlertFacts, language: AlertLanguage) {
  const template = OWNER_ALERT_TEMPLATES[facts.kind][language];
  switch (facts.kind) {
    case "new_order":
      return {
        template,
        params: [
          cleanTemplateParam(facts.customerName ?? `+${facts.customerWaId}`),
          String(facts.itemCount),
          cleanTemplateParam(formatMoney(facts.totalMinor, facts.currency)),
        ],
      };
    case "handoff":
      return {
        template,
        params: [
          cleanTemplateParam(facts.customerName ?? `+${facts.customerWaId}`),
          cleanTemplateParam(
            (HANDOFF_REASON_WORDS[facts.reason] ?? HANDOFF_REASON_WORDS.other!)[language],
          ),
        ],
      };
    case "daily_summary":
      return {
        template,
        params: [
          String(facts.ordersToday),
          cleanTemplateParam(formatMoney(facts.salesTodayMinor, facts.currency)),
          String(facts.chatsToday),
          String(facts.needPerson),
        ],
      };
  }
}
