/** The most WhatsApp allows for a voice note or audio file (16 MB). Anything bigger is refused. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

export type AudioRef = {
  /** Meta's id for the file. It is exchanged for a short-lived download link. */
  mediaId: string;
  mimeType: string;
  /** True for a note recorded in the chat, false for an audio file the customer attached. */
  isVoiceNote: boolean;
};

/**
 * Finds the audio in an inbound WhatsApp message (the message object stored in `raw`).
 * Returns null for anything that is not an audio message.
 */
export function audioFromRaw(raw: unknown): AudioRef | null {
  const message = raw as { type?: unknown; audio?: unknown } | null;
  if (!message || message.type !== "audio") return null;
  const audio = message.audio as { id?: unknown; mime_type?: unknown; voice?: unknown } | null;
  if (!audio || typeof audio.id !== "string" || audio.id.length === 0) return null;
  return {
    mediaId: audio.id,
    mimeType: typeof audio.mime_type === "string" ? audio.mime_type : "audio/ogg; codecs=opus",
    isVoiceNote: audio.voice === true,
  };
}

/** Voice notes arrive as "audio/ogg; codecs=opus". */
export function isOggOpusMime(mimeType: string): boolean {
  const [type, ...params] = mimeType
    .toLowerCase()
    .split(";")
    .map((s) => s.trim());
  if (type !== "audio/ogg") return false;
  const codecs = params.find((p) => p.startsWith("codecs="));
  return codecs === undefined || codecs.includes("opus");
}
