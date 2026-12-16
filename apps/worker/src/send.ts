import { WhatsAppSendError, isWithinServiceWindow, normalizeInteractive } from "@app/core";
import type { Interactive, Logger, SecretBox, WhatsAppClient } from "@app/core";
import { lockOutboundForSend, markOutboundFailed, markOutboundSent, withTenant } from "@app/db";
import type { Db, OutboundJob } from "@app/db";

export type SendDeps = {
  db: Db;
  whatsapp: WhatsAppClient;
  log: Logger;
  secretBox?: SecretBox;
  now?: () => Date;
};

export type SendOutcome = "sent" | "skipped" | "failed";

/**
 * Sends one queued outbound message.
 *
 * - Idempotent: the message row is locked, and only a 'queued' message is sent, so a
 *   duplicate or retried job never sends it twice.
 * - Window: outside the 24-hour window the message is marked failed (templates come later).
 * - Retries: a retryable WhatsApp error (429/5xx) or network error throws, the transaction
 *   rolls back and pg-boss retries. On the final attempt the message is marked failed.
 */
export async function sendOutbound(
  deps: SendDeps,
  job: OutboundJob,
  opts: { finalAttempt: boolean },
): Promise<SendOutcome> {
  const { db, whatsapp, log } = deps;
  const now = deps.now?.() ?? new Date();

  try {
    return await withTenant(db, job.clientId, async (tx) => {
      const msg = await lockOutboundForSend(tx, job.messageId);
      if (!msg) {
        log.warn({ messageId: job.messageId }, "outbound message not found, dropping job");
        return "skipped" as const;
      }
      if (msg.status !== "queued") return "skipped" as const; // already sent or failed

      if (!isWithinServiceWindow(msg.lastInboundAt, now)) {
        await markOutboundFailed(tx, msg.messageId, "outside_24h_window");
        log.warn({ messageId: msg.messageId }, "outside 24-hour window, not sent");
        return "failed" as const;
      }

      // Per-number token, stored encrypted. Without one the client's default token is used.
      let accessToken: string | undefined;
      if (msg.accessTokenEncrypted) {
        try {
          if (!deps.secretBox) throw new Error("ENCRYPTION_KEY is not configured");
          accessToken = deps.secretBox.decrypt(msg.accessTokenEncrypted, msg.waPhoneNumberId);
        } catch (err) {
          await markOutboundFailed(tx, msg.messageId, "token_unreadable");
          log.error({ err, messageId: msg.messageId }, "cannot decrypt access token");
          return "failed" as const;
        }
      }

      const target = { waPhoneNumberId: msg.waPhoneNumberId, to: msg.customerWaId, accessToken };
      const sendPlain = () => whatsapp.sendText({ ...target, text: msg.body ?? "" });

      try {
        // Re-checked at send time so a corrupt row can never reach WhatsApp as broken buttons.
        let interactive: Interactive | null = null;
        if (msg.type === "interactive" && msg.raw) {
          try {
            interactive = normalizeInteractive(msg.raw as Interactive);
          } catch (err) {
            log.warn({ err, messageId: msg.messageId }, "invalid buttons, sending plain text");
          }
        }

        let sent;
        if (interactive) {
          try {
            sent = await whatsapp.sendInteractive({ ...target, interactive });
          } catch (err) {
            // A definitive refusal of the buttons: the plain-text version lists the same
            // options, so send that rather than lose the reply. Retryable and network
            // errors still propagate and are retried as buttons.
            const refused =
              err instanceof WhatsAppSendError && !err.retryable && err.status !== 401;
            if (!refused) throw err;
            log.warn({ err, messageId: msg.messageId }, "buttons refused, sending plain text");
            sent = await sendPlain();
          }
        } else {
          sent = await sendPlain();
        }
        await markOutboundSent(tx, msg.messageId, sent.waMessageId);
        return "sent" as const;
      } catch (err) {
        if (err instanceof WhatsAppSendError && !err.retryable) {
          await markOutboundFailed(tx, msg.messageId, `whatsapp_${err.status}`);
          log.error({ err, messageId: msg.messageId }, "send rejected by WhatsApp");
          return "failed" as const;
        }
        throw err; // retryable or network error: roll back and retry
      }
    });
  } catch (err) {
    if (!opts.finalAttempt) throw err;
    await withTenant(db, job.clientId, (tx) =>
      markOutboundFailed(tx, job.messageId, "retries_exhausted"),
    );
    log.error({ err, messageId: job.messageId }, "send failed after all retries");
    throw err;
  }
}
