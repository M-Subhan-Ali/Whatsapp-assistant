/**
 * Builds synthetic Ogg/Opus voice notes for tests and for running the product without real
 * recordings. They have valid page structure and the right length, but no real speech inside.
 * The page checksum is left at zero: inspectOggOpus does not check it.
 */

/** One Ogg page. */
export function oggPage(opts: { granule: bigint; body: Uint8Array; first?: boolean }): Uint8Array {
  const segments: number[] = [];
  for (let left = opts.body.length; ; left -= 255) {
    segments.push(Math.min(left, 255));
    if (left < 255) break;
  }
  const out = new Uint8Array(27 + segments.length + opts.body.length);
  out.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  out[5] = opts.first ? 0x02 : 0x00;
  new DataView(out.buffer).setBigUint64(6, opts.granule, true);
  out[26] = segments.length;
  out.set(segments, 27);
  out.set(opts.body, 27 + segments.length);
  return out;
}

/** The "OpusHead" block that opens every Opus stream. */
export function opusHead(channels: number, preSkip: number): Uint8Array {
  const body = new Uint8Array(19);
  body.set(
    [...("OpusHead" as string)].map((c) => c.charCodeAt(0)),
    0,
  );
  body[8] = 1; // version
  body[9] = channels;
  new DataView(body.buffer).setUint16(10, preSkip, true);
  new DataView(body.buffer).setUint32(12, 48_000, true);
  return body;
}

export function joinBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A voice note of the given length: header page, tags page, then audio pages. */
export function makeVoiceNote(
  seconds: number,
  opts: { channels?: number; preSkip?: number } = {},
): Uint8Array {
  const preSkip = opts.preSkip ?? 312;
  const total = BigInt(Math.round(seconds * 48_000)) + BigInt(preSkip);
  return joinBytes(
    oggPage({ granule: 0n, body: opusHead(opts.channels ?? 1, preSkip), first: true }),
    oggPage({ granule: 0n, body: new Uint8Array(40) }), // OpusTags
    oggPage({ granule: total / 2n, body: new Uint8Array(500) }),
    oggPage({ granule: total, body: new Uint8Array(300) }),
  );
}
