import {
  handoffNotice,
  speechCostMicros,
  SpeechToTextError,
  voiceNotice,
  type Logger,
  type SecretBox,
  type SpeechToText,
  type Transcript,
  type VoiceProblem,
  type WhatsAppClient,
} from "@app/core";
import {
  FAILED_ATTEMPTS_LIMIT,
  getClientProfile,
  getConversationNumber,
  handOffConversation,
  listKnowledge,
  queueOutboundMessage,
  recordFailedAttempt,
  recordSpeechUsage,
  resetFailedAttempts,
  saveTranscript,
  withTenant,
  type Db,
  type OutboundJob,
  type PendingMessage,
  type Tx,
} from "@app/db";
import { customerWords } from "../reply.ts";
import { fetchVoiceNote } from "./voice.ts";

export type VoiceDeps = {
  whatsapp: WhatsAppClient;
  speech: SpeechToText;
  /** Decrypts the per-number WhatsApp token needed to download a voice note. */
  secretBox?: SecretBox;
  /** Below this confidence the words are not trusted. Default 0.5. */
  minConfidence?: number;
  /** Above this chance of "no speech" the recording counts as silence. Default 0.6. */
  maxNoSpeech?: number;
  /** What the speech service charges per minute of audio, for cost tracking. */
  usdPerMinute?: number;
};

type Env = {
  db: Db;
  log: Logger;
  enqueueOutbound: (job: OutboundJob) => Promise<unknown>;
  voice: VoiceDeps;
};

export type TranscriptionOutcome =
  /** Every voice note now has its words saved: carry on as if the customer had typed. */
  | { kind: "ready" }
  /** The customer got a reply or the chat went to the owner: nothing more to do for this job. */
  | { kind: "replied"; outcome: string };

/** A voice note that has not been turned into words yet. */
export const needsTranscript = (m: Pick<PendingMessage, "type" | "body" | "transcript">) =>
  m.type === "audio" && !m.body && !m.transcript;

/**
 * Decides whether a transcript can be trusted. A recording that is silent, empty or hard to
 * make out must not be turned into an order: wrong words would become wrong food.
 */
export function assessTranscript(
  t: Pick<Transcript, "text" | "confidence" | "noSpeechProbability">,
  limits: { minConfidence?: number; maxNoSpeech?: number } = {},
): { clear: true } | { clear: false; why: "empty" | "no_speech" | "low_confidence" } {
  if (!t.text.trim()) return { clear: false, why: "empty" };
  if (t.noSpeechProbability !== undefined && t.noSpeechProbability > (limits.maxNoSpeech ?? 0.6)) {
    return { clear: false, why: "no_speech" };
  }
  if (t.confidence !== undefined && t.confidence < (limits.minConfidence ?? 0.5)) {
    return { clear: false, why: "low_confidence" };
  }
  return { clear: true };
}

/**
 * Turns the conversation's waiting voice notes into words. The download and the speech service
 * are slow network calls, so no database lock is held while they run.
 *
 *  - Each note is transcribed once: the words are saved together with the speech usage, in one
 *    transaction, so a retried job neither pays for it again nor records it twice.
 *  - The recording is never stored. It lives in memory only, and is wiped the moment the speech
 *    service has answered (or failed), whatever happens next. Only the words are kept.
 *  - Meta or the speech service having trouble throws, so the queue retries the job.
 *  - A recording that cannot be used (wrong format, too long, expired) gets a plain reply
 *    saying what to do instead.
 *  - Unclear speech gets "please say it again". A second unclear one in a row hands the chat to
 *    the owner, the same rule as for typed messages the bot cannot understand. Unclear audio was
 *    still processed (and billed), so its usage is recorded too.
 */
export async function transcribePending(
  env: Env,
  input: { clientId: string; conversationId: string; pending: PendingMessage[] },
): Promise<TranscriptionOutcome> {
  const { db, log, voice } = env;
  const { clientId, conversationId } = input;
  const todo = input.pending.filter(needsTranscript);
  if (todo.length === 0) return { kind: "ready" };

  const setup = await withTenant(db, clientId, async (tx) => {
    const client = await getClientProfile(tx, clientId);
    const number = await getConversationNumber(tx, conversationId);
    const menu = await listKnowledge(tx, { kind: "menu_item" });
    return { client, number, menu };
  });
  const lastTypedText = customerWords(input.pending).at(-1);
  const notice = (problem: VoiceProblem) =>
    voiceNotice(problem, {
      lastTypedText,
      businessDefaultLanguage: setup.client.defaultLanguage,
    });

  // These work inside a transaction the caller already holds, so related changes land together.
  const queueReply = async (tx: Tx, body: string) => {
    const messageId = await queueOutboundMessage(tx, { clientId, conversationId, body });
    await env.enqueueOutbound({ clientId, messageId });
  };
  const handOff = async (tx: Tx, reason: "other" | "failed_attempts", note: string) => {
    await handOffConversation(tx, conversationId, reason, note);
    await queueReply(tx, handoffNotice(lastTypedText ?? "", setup.client.defaultLanguage));
  };

  /** Sends a plain reply (which counts as the answer to the voice note). */
  const reply = (body: string, outcome: string) =>
    withTenant(db, clientId, async (tx) => {
      await queueReply(tx, body);
      return { kind: "replied", outcome } as const;
    });

  /** Something we cannot fix: the owner takes over, and the customer is told. */
  const handToOwner = (reason: "other" | "failed_attempts", note: string, outcome: string) =>
    withTenant(db, clientId, async (tx) => {
      await handOff(tx, reason, note);
      return { kind: "replied", outcome } as const;
    });

  let accessToken: string | undefined;
  if (setup.number?.accessTokenEncrypted) {
    try {
      if (!voice.secretBox) throw new Error("ENCRYPTION_KEY is not configured");
      accessToken = voice.secretBox.decrypt(
        setup.number.accessTokenEncrypted,
        setup.number.waPhoneNumberId,
      );
    } catch (err) {
      log.error({ err, conversationId }, "cannot decrypt access token for voice note");
      return handToOwner(
        "other",
        "Cannot read the WhatsApp access token",
        "voice:token_unreadable",
      );
    }
  }

  const vocabulary = setup.menu.flatMap((m) => [
    m.name,
    ...(((m.data as { aliases?: unknown })?.aliases as unknown[] | undefined) ?? []).map(String),
  ]);

  for (const message of todo) {
    const note = await fetchVoiceNote(voice.whatsapp, { raw: message.raw, accessToken });
    if (!note.ok) {
      if (note.reason === "no_audio") continue;
      if (note.reason === "download_failed") {
        if (note.retryable) throw new Error("voice note download failed, will retry");
        return handToOwner("other", "Voice note could not be downloaded", "voice:download_failed");
      }
      return reply(notice(note.reason), `voice:${note.reason}`);
    }

    let transcript: Transcript;
    try {
      transcript = await voice.speech.transcribe({
        audio: note.note.data,
        mimeType: note.note.mimeType,
        vocabulary,
      });
    } catch (err) {
      if (err instanceof SpeechToTextError && !err.retryable) {
        log.error({ err, conversationId }, "speech service rejected the recording");
        return handToOwner("other", "Speech-to-text failed for a voice note", "voice:stt_failed");
      }
      throw err; // outage, rate limit or timeout: the queue retries (and downloads it afresh)
    } finally {
      // Delete the audio: overwrite it so no copy of the customer's voice lingers in memory.
      note.note.data.fill(0);
    }

    const usage = {
      clientId,
      conversationId,
      seconds: note.note.durationSeconds,
      costMicros: speechCostMicros(note.note.durationSeconds, voice.usdPerMinute),
      provider: transcript.provider,
    };

    const verdict = assessTranscript(transcript, voice);
    if (!verdict.clear) {
      log.info({ conversationId, why: verdict.why }, "voice note unclear");
      // One transaction: the billing record, the strike, and the reply or handoff.
      return withTenant(db, clientId, async (tx) => {
        await recordSpeechUsage(tx, usage);
        const attempts = await recordFailedAttempt(tx, conversationId);
        if (attempts >= FAILED_ATTEMPTS_LIMIT) {
          await handOff(tx, "failed_attempts", "Voice notes were unclear twice in a row");
          return { kind: "replied", outcome: "voice:unclear_handoff" } as const;
        }
        await queueReply(tx, notice("unclear"));
        return { kind: "replied", outcome: "voice:unclear" } as const;
      });
    }

    await withTenant(db, clientId, async (tx) => {
      await saveTranscript(tx, message.id, transcript.text);
      await resetFailedAttempts(tx, conversationId);
      await recordSpeechUsage(tx, usage);
    });
  }
  return { kind: "ready" };
}
