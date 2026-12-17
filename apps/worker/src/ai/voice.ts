import {
  audioFromRaw,
  inspectOggOpus,
  isOggOpusMime,
  WhatsAppMediaError,
  type WhatsAppClient,
} from "@app/core";

/**
 * Longest voice note we will transcribe. Orders are a few sentences; anything much longer is
 * probably not an order, and speech-to-text is billed by the second.
 */
export const MAX_VOICE_SECONDS = 120;

export type VoiceNote = {
  data: Uint8Array;
  mimeType: string;
  durationSeconds: number;
  /** False when the customer attached an audio file instead of recording in the chat. */
  isVoiceNote: boolean;
};

export type VoiceFailure =
  | "no_audio" // the message holds no audio
  | "unsupported_format" // not Ogg/Opus, so we cannot read it: ask the customer to record one
  | "too_long"
  | "unavailable" // Meta no longer has the file (links expire): ask the customer to send it again
  | "download_failed"; // trouble reaching Meta

export type VoiceResult =
  { ok: true; note: VoiceNote } | { ok: false; reason: VoiceFailure; retryable: boolean };

const fail = (reason: VoiceFailure, retryable = false): VoiceResult => ({
  ok: false,
  reason,
  retryable,
});

/**
 * Turns an inbound audio message into a checked recording, ready for speech-to-text. The
 * recording is held in memory only. The declared type is checked before downloading, and the
 * file's own bytes are checked after, because the label alone proves nothing.
 *
 * `retryable` says whether trying the same job again could help (a network or Meta outage), as
 * opposed to a problem with the recording itself.
 */
export async function fetchVoiceNote(
  whatsapp: WhatsAppClient,
  input: { raw: unknown; accessToken?: string },
  opts: { maxSeconds?: number } = {},
): Promise<VoiceResult> {
  const ref = audioFromRaw(input.raw);
  if (!ref) return fail("no_audio");
  if (!isOggOpusMime(ref.mimeType)) return fail("unsupported_format");

  let media;
  try {
    media = await whatsapp.downloadMedia({ mediaId: ref.mediaId, accessToken: input.accessToken });
  } catch (err) {
    if (err instanceof WhatsAppMediaError) {
      if (err.status === 404 || err.status === 410) return fail("unavailable");
      if (err.status === 413) return fail("too_long");
      return fail("download_failed", err.retryable);
    }
    return fail("download_failed", true); // network error or timeout
  }

  const inspected = inspectOggOpus(media.data);
  if (!inspected.ok) {
    // A cut-off file may be a partial download: worth another try. Anything else is the file.
    return inspected.reason === "truncated"
      ? fail("download_failed", true)
      : fail("unsupported_format");
  }
  if (inspected.info.durationSeconds > (opts.maxSeconds ?? MAX_VOICE_SECONDS)) {
    return fail("too_long");
  }

  return {
    ok: true,
    note: {
      data: media.data,
      mimeType: media.mimeType,
      durationSeconds: inspected.info.durationSeconds,
      isVoiceNote: ref.isVoiceNote,
    },
  };
}
