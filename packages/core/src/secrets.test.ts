import { test } from "node:test";
import assert from "node:assert/strict";
import { createSecretBox, generateEncryptionKey, parseEncryptionKey } from "./secrets.ts";

const box = createSecretBox(generateEncryptionKey());

test("round trips and never contains the plaintext", () => {
  const blob = box.encrypt("EAAG-secret-token", "phone-1");
  assert.ok(!blob.includes("EAAG"));
  assert.match(blob, /^v1\./);
  assert.equal(box.decrypt(blob, "phone-1"), "EAAG-secret-token");
});

test("the same value encrypts differently each time", () => {
  assert.notEqual(box.encrypt("x", "a"), box.encrypt("x", "a"));
});

test("fails when the ciphertext is tampered with", () => {
  const blob = box.encrypt("secret", "a");
  const parts = blob.split(".");
  parts[3] = Buffer.from("tampered!!").toString("base64url");
  assert.throws(() => box.decrypt(parts.join("."), "a"));
});

test("fails with a different key or a different aad", () => {
  const blob = box.encrypt("secret", "phone-1");
  assert.throws(() => createSecretBox(generateEncryptionKey()).decrypt(blob, "phone-1"));
  assert.throws(() => box.decrypt(blob, "phone-2"));
});

test("rejects unknown formats", () => {
  assert.throws(() => box.decrypt("v9.a.b.c", "a"), /unsupported/);
  assert.throws(() => box.decrypt("garbage", "a"), /unsupported/);
});

test("accepts base64 and hex keys, rejects other lengths", () => {
  assert.equal(parseEncryptionKey("a".repeat(64)).length, 32);
  assert.equal(parseEncryptionKey(generateEncryptionKey()).length, 32);
  assert.throws(() => parseEncryptionKey("short"), /32 bytes/);
});
