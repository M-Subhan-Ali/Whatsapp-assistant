import { captureError, type Logger } from "@app/core";
import type { AlertKind } from "@app/db";

/**
 * How the owner gets told. Today it is the log and Sentry; the owner dashboard and
 * push or WhatsApp alerts (Phase 6) plug in here by implementing this interface.
 */
export interface AlertNotifier {
  notify(alert: { clientId: string; kind: AlertKind; message: string }): Promise<void>;
}

export class LoggingAlertNotifier implements AlertNotifier {
  private readonly log: Logger;
  constructor(log: Logger) {
    this.log = log;
  }

  async notify(alert: { clientId: string; kind: AlertKind; message: string }): Promise<void> {
    this.log.error({ clientId: alert.clientId, kind: alert.kind }, `owner alert: ${alert.message}`);
    captureError(new Error(`owner alert (${alert.kind}): ${alert.message}`), {
      clientId: alert.clientId,
    });
  }
}

/** Test double: remembers what it was asked to send. */
export class RecordingAlertNotifier implements AlertNotifier {
  readonly sent: { clientId: string; kind: AlertKind; message: string }[] = [];
  async notify(alert: { clientId: string; kind: AlertKind; message: string }): Promise<void> {
    this.sent.push(alert);
  }
}
