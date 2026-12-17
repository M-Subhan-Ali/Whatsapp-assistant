import { test } from "node:test";
import assert from "node:assert/strict";
import { audioFromRaw, isOggOpusMime, MAX_MEDIA_BYTES } from "./media.ts";

test("finds the media id of a voice note", () => {
  const raw = {
    id: "wamid.1",
    from: "92300",
    type: "audio",
    audio: { id: "media-123", mime_type: "audio/ogg; codecs=opus", voice: true },
  };
  assert.deepEqual(audioFromRaw(raw), {
    mediaId: "media-123",
    mimeType: "audio/ogg; codecs=opus",
    isVoiceNote: true,
  });
});

test("an attached audio file is not a voice note", () => {
  const raw = { type: "audio", audio: { id: "m2", mime_type: "audio/mpeg" } };
  assert.deepEqual(audioFromRaw(raw), {
    mediaId: "m2",
    mimeType: "audio/mpeg",
    isVoiceNote: false,
  });
});

test("a missing mime type is treated as a voice note's usual format", () => {
  assert.equal(
    audioFromRaw({ type: "audio", audio: { id: "m3" } })?.mimeType,
    "audio/ogg; codecs=opus",
  );
});

test("text, images and broken audio messages have no audio", () => {
  assert.equal(audioFromRaw({ type: "text", text: { body: "hi" } }), null);
  assert.equal(audioFromRaw({ type: "image", image: { id: "i1" } }), null);
  assert.equal(audioFromRaw({ type: "audio" }), null);
  assert.equal(audioFromRaw({ type: "audio", audio: { id: "" } }), null);
  assert.equal(audioFromRaw({ type: "audio", audio: { id: 42 } }), null);
  assert.equal(audioFromRaw(null), null);
  assert.equal(audioFromRaw({}), null);
});

test("recognises Ogg Opus, and nothing else", () => {
  assert.equal(isOggOpusMime("audio/ogg; codecs=opus"), true);
  assert.equal(isOggOpusMime("audio/ogg;codecs=opus"), true);
  assert.equal(isOggOpusMime("AUDIO/OGG; CODECS=OPUS"), true);
  assert.equal(isOggOpusMime("audio/ogg"), true);
  assert.equal(isOggOpusMime("audio/ogg; codecs=vorbis"), false);
  assert.equal(isOggOpusMime("audio/mpeg"), false);
  assert.equal(isOggOpusMime("video/ogg"), false);
});

test("the size limit is WhatsApp's 16 MB", () => {
  assert.equal(MAX_MEDIA_BYTES, 16_777_216);
});
