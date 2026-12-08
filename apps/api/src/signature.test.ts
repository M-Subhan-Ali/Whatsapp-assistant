import { test } from "node:test";
import assert from "node:assert/strict";
import { signBody, verifySignature } from "./signature.ts";

const secret = "app-secret";
const body = '{"object":"whatsapp_business_account"}';

test("accepts a correct signature", () => {
  assert.equal(verifySignature(body, signBody(body, secret), secret), true);
});

test("rejects a tampered body, wrong secret, or malformed header", () => {
  const sig = signBody(body, secret);
  assert.equal(verifySignature(body + " ", sig, secret), false);
  assert.equal(verifySignature(body, sig, "other-secret"), false);
  assert.equal(verifySignature(body, null, secret), false);
  assert.equal(verifySignature(body, "sha1=abcd", secret), false);
  assert.equal(verifySignature(body, "sha256=nothex", secret), false);
  assert.equal(verifySignature(body, "sha256=", secret), false);
});
