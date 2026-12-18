import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FakeWhatsAppClient,
  makeVoiceNote,
  WhatsAppMediaError,
  type DownloadMediaInput,
  type WhatsAppClient,
} from "@app/core";
import { fetchVoiceNote, MAX_VOICE_SECONDS } from "./voice.ts";

const OGG = "audio/ogg; codecs=opus";
const message = (id: string, mime = OGG, voice = true) => ({
  type: "audio",
  audio: { id, mime_type: mime, voice },
});

/** A client whose downloads are scripted, and which counts how many were attempted. */
function client(
  download: (input: DownloadMediaInput) => Promise<{ data: Uint8Array; mimeType: string }>,
) {
  const calls: DownloadMediaInput[] = [];
  const whatsapp: WhatsAppClient = {
    async sendText() {
      throw new Error("not used");
    },
    async sendInteractive() {
      throw new Error("not used");
    },
    async sendTemplate() {
      throw new Error("not used");
    },
    async downloadMedia(input) {
      calls.push(input);
      return download(input);
    },
  };
  return { whatsapp, calls };
}

test("a voice note is downloaded, checked, and returned with its length", async () => {
  const fake = new FakeWhatsAppClient();
  const data = makeVoiceNote(8);
  fake.addMedia("m1", { data, mimeType: OGG });

  const res = await fetchVoiceNote(fake, { raw: message("m1") });
  assert.ok(res.ok);
  if (res.ok) {
    assert.equal(res.note.durationSeconds, 8);
    assert.equal(res.note.isVoiceNote, true);
    assert.deepEqual(res.note.data, data);
  }
});

test("the per-number token is passed to the download", async () => {
  const { whatsapp, calls } = client(async () => ({ data: makeVoiceNote(3), mimeType: OGG }));
  await fetchVoiceNote(whatsapp, { raw: message("m1"), accessToken: "per-number" });
  assert.deepEqual(calls, [{ mediaId: "m1", accessToken: "per-number" }]);
});

test("an attached audio file is flagged as not a voice note", async () => {
  const fake = new FakeWhatsAppClient();
  fake.addMedia("m1", { data: makeVoiceNote(5), mimeType: OGG });
  const res = await fetchVoiceNote(fake, { raw: message("m1", OGG, false) });
  assert.ok(res.ok && res.note.isVoiceNote === false);
});

test("messages without audio are not downloaded", async () => {
  const { whatsapp, calls } = client(async () => {
    throw new Error("should not be called");
  });
  const res = await fetchVoiceNote(whatsapp, { raw: { type: "text", text: { body: "hi" } } });
  assert.deepEqual(res, { ok: false, reason: "no_audio", retryable: false });
  assert.equal(calls.length, 0);
});

test("a declared format we cannot read is refused before downloading anything", async () => {
  const { whatsapp, calls } = client(async () => {
    throw new Error("should not be called");
  });
  const res = await fetchVoiceNote(whatsapp, { raw: message("m1", "audio/mpeg") });
  assert.deepEqual(res, { ok: false, reason: "unsupported_format", retryable: false });
  assert.equal(calls.length, 0);
});

test("a file labelled Ogg Opus that is really something else is refused", async () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0x21, 1, 2, 3]);
  const { whatsapp } = client(async () => ({ data: mp3, mimeType: OGG }));
  const res = await fetchVoiceNote(whatsapp, { raw: message("m1") });
  assert.deepEqual(res, { ok: false, reason: "unsupported_format", retryable: false });
});

test("a recording longer than the limit is refused", async () => {
  const fake = new FakeWhatsAppClient();
  fake.addMedia("long", { data: makeVoiceNote(MAX_VOICE_SECONDS + 30), mimeType: OGG });
  fake.addMedia("edge", { data: makeVoiceNote(MAX_VOICE_SECONDS), mimeType: OGG });
  assert.deepEqual(await fetchVoiceNote(fake, { raw: message("long") }), {
    ok: false,
    reason: "too_long",
    retryable: false,
  });
  assert.ok((await fetchVoiceNote(fake, { raw: message("edge") })).ok); // exactly at the limit
});

test("the limit can be changed per call", async () => {
  const fake = new FakeWhatsAppClient();
  fake.addMedia("m1", { data: makeVoiceNote(20), mimeType: OGG });
  const res = await fetchVoiceNote(fake, { raw: message("m1") }, { maxSeconds: 10 });
  assert.ok(!res.ok && res.reason === "too_long");
});

test("media Meta no longer has is permanent: ask the customer to send it again", async () => {
  const fake = new FakeWhatsAppClient(); // nothing stored: 404
  assert.deepEqual(await fetchVoiceNote(fake, { raw: message("gone") }), {
    ok: false,
    reason: "unavailable",
    retryable: false,
  });
});

test("an outage at Meta or a network error is worth retrying", async () => {
  const outage = client(async () => {
    throw new WhatsAppMediaError("meta down", 503);
  });
  assert.deepEqual(await fetchVoiceNote(outage.whatsapp, { raw: message("m1") }), {
    ok: false,
    reason: "download_failed",
    retryable: true,
  });

  const network = client(async () => {
    throw new TypeError("fetch failed");
  });
  assert.deepEqual(await fetchVoiceNote(network.whatsapp, { raw: message("m1") }), {
    ok: false,
    reason: "download_failed",
    retryable: true,
  });
});

test("a damaged or oversized download is not retried", async () => {
  const damaged = client(async () => {
    throw new WhatsAppMediaError("checksum", 422);
  });
  const res = await fetchVoiceNote(damaged.whatsapp, { raw: message("m1") });
  assert.deepEqual(res, { ok: false, reason: "download_failed", retryable: false });

  const huge = client(async () => {
    throw new WhatsAppMediaError("too large", 413);
  });
  assert.ok(!(await fetchVoiceNote(huge.whatsapp, { raw: message("m1") })).ok);
});

test("a file cut off inside its first page looks like a partial download: retry", async () => {
  const { whatsapp } = client(async () => ({
    data: makeVoiceNote(5).subarray(0, 40),
    mimeType: OGG,
  }));
  const res = await fetchVoiceNote(whatsapp, { raw: message("m1") });
  assert.deepEqual(res, { ok: false, reason: "download_failed", retryable: true });
});
