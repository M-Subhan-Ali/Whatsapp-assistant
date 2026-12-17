import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectOggOpus } from "./ogg-opus.ts";
import {
  joinBytes as join,
  makeVoiceNote as voiceNote,
  oggPage as page,
  opusHead,
} from "./ogg-opus-fixture.ts";

test("reads the length and channels of a voice note", () => {
  const res = inspectOggOpus(voiceNote(12.5));
  assert.ok(res.ok);
  if (res.ok) {
    assert.equal(res.info.durationSeconds, 12.5);
    assert.equal(res.info.channels, 1);
  }
});

test("the pre-skip padding is not counted as speech", () => {
  const res = inspectOggOpus(voiceNote(3, { preSkip: 3840 }));
  assert.ok(res.ok && res.info.durationSeconds === 3);
});

test("a long recording whose pages need many segments still parses", () => {
  const bytes = join(
    page({ granule: 0n, body: opusHead(1, 312), first: true }),
    page({ granule: 48_000n * 60n + 312n, body: new Uint8Array(100_000) }),
  );
  const res = inspectOggOpus(bytes);
  assert.ok(res.ok && res.info.durationSeconds === 60);
});

test("a recording cut off mid-page uses the pages that arrived whole", () => {
  const whole = voiceNote(10);
  const res = inspectOggOpus(whole.subarray(0, whole.length - 100));
  assert.ok(res.ok);
  if (res.ok) assert.ok(res.info.durationSeconds > 4 && res.info.durationSeconds < 10);
});

test("other file types are refused", () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0x21]); // "ID3"
  assert.deepEqual(inspectOggOpus(mp3), { ok: false, reason: "not_ogg" });
  assert.deepEqual(inspectOggOpus(new Uint8Array()), { ok: false, reason: "not_ogg" });
});

test("an Ogg file that holds Vorbis, not Opus, is refused", () => {
  const vorbis = page({ granule: 0n, body: new Uint8Array(30).fill(1), first: true });
  assert.deepEqual(inspectOggOpus(vorbis), { ok: false, reason: "not_opus" });
});

test("a recording with a header but no audio is refused", () => {
  const empty = page({ granule: 0n, body: opusHead(1, 312), first: true });
  assert.deepEqual(inspectOggOpus(empty), { ok: false, reason: "no_audio" });
});

test("a file cut off inside its first page is refused", () => {
  const head = voiceNote(5).subarray(0, 40);
  assert.deepEqual(inspectOggOpus(head), { ok: false, reason: "truncated" });
});
