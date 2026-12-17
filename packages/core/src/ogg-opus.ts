/**
 * WhatsApp voice notes are Ogg files holding Opus audio (mime type "audio/ogg; codecs=opus").
 * Speech-to-text services accept that format directly, so no conversion is needed. What we do
 * need is to confirm the file really is Ogg/Opus (not something else with an audio label) and to
 * read its length, which is what speech-to-text is billed on.
 *
 * An Ogg file is a series of "pages". The first holds an "OpusHead" header (channels, pre-skip),
 * and every page records how many audio samples have been played up to its end. The last page's
 * count, minus the pre-skip, divided by 48,000 samples a second, is the duration.
 */

export type OggOpusInfo = {
  channels: number;
  /** Length of the recording in seconds. */
  durationSeconds: number;
};

export type OggOpusResult =
  | { ok: true; info: OggOpusInfo }
  | { ok: false; reason: "not_ogg" | "not_opus" | "truncated" | "no_audio" };

const OPUS_SAMPLE_RATE = 48_000;
const PAGE_HEADER_BYTES = 27;
const NO_GRANULE = 0xffff_ffff_ffff_ffffn; // "no packet ends on this page"

const ascii = (data: Uint8Array, start: number, text: string) =>
  data.length >= start + text.length &&
  [...text].every((c, i) => data[start + i] === c.charCodeAt(0));

export function inspectOggOpus(data: Uint8Array): OggOpusResult {
  if (!ascii(data, 0, "OggS")) return { ok: false, reason: "not_ogg" };

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 0;
  let pages = 0;
  let channels = 0;
  let preSkip = 0;
  let lastGranule: bigint | null = null;

  while (offset + PAGE_HEADER_BYTES <= data.length && ascii(data, offset, "OggS")) {
    const segments = data[offset + 26]!;
    const bodyStart = offset + PAGE_HEADER_BYTES + segments;
    if (bodyStart > data.length) break;
    let bodyLength = 0;
    for (let i = 0; i < segments; i++) bodyLength += data[offset + PAGE_HEADER_BYTES + i]!;
    const pageEnd = bodyStart + bodyLength;
    if (pageEnd > data.length) break; // cut off mid-page: use what is complete

    if (pages === 0) {
      if (!ascii(data, bodyStart, "OpusHead") || bodyLength < 19) {
        return { ok: false, reason: "not_opus" };
      }
      channels = data[bodyStart + 9]!;
      preSkip = view.getUint16(bodyStart + 10, true);
    }
    const granule = view.getBigUint64(offset + 6, true);
    if (granule !== NO_GRANULE) lastGranule = granule;

    pages += 1;
    offset = pageEnd;
  }

  if (pages === 0) return { ok: false, reason: "truncated" };
  if (lastGranule === null || lastGranule <= BigInt(preSkip))
    return { ok: false, reason: "no_audio" };

  return {
    ok: true,
    info: {
      channels,
      durationSeconds: Number(lastGranule - BigInt(preSkip)) / OPUS_SAMPLE_RATE,
    },
  };
}
