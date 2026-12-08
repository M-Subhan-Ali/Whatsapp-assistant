import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.ts";
import { signBody } from "./signature.ts";

const app = createApp({ verifyToken: "secret-token", appSecret: "app-secret" });
const url = (q: string) => `/webhook?${q}`;

test("GET /health returns ok", async () => {
  const res = await app.request("/health");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
});

test("webhook verification echoes the challenge", async () => {
  const res = await app.request(
    url("hub.mode=subscribe&hub.verify_token=secret-token&hub.challenge=12345"),
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "12345");
});

test("webhook verification rejects a wrong token", async () => {
  const res = await app.request(
    url("hub.mode=subscribe&hub.verify_token=wrong-token&hub.challenge=12345"),
  );
  assert.equal(res.status, 403);
});

test("webhook verification rejects a wrong mode or missing params", async () => {
  const badMode = await app.request(
    url("hub.mode=unsubscribe&hub.verify_token=secret-token&hub.challenge=1"),
  );
  assert.equal(badMode.status, 403);
  const missing = await app.request("/webhook");
  assert.equal(missing.status, 403);
});

const post = (body: string, signature?: string) =>
  app.request("/webhook", {
    method: "POST",
    body,
    headers: signature ? { "x-hub-signature-256": signature } : {},
  });

test("POST /webhook accepts a correctly signed body", async () => {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
  const res = await post(body, signBody(body, "app-secret"));
  assert.equal(res.status, 200);
});

test("POST /webhook rejects a missing signature", async () => {
  assert.equal((await post("{}")).status, 401);
});

test("POST /webhook rejects a wrong signature", async () => {
  assert.equal((await post("{}", signBody("{}", "wrong-secret"))).status, 401);
});

test("POST /webhook rejects a body changed after signing", async () => {
  const sig = signBody('{"a":1}', "app-secret");
  assert.equal((await post('{"a":2}', sig)).status, 401);
});

test("POST /webhook returns 400 for a signed body that is not JSON", async () => {
  const body = "not json";
  assert.equal((await post(body, signBody(body, "app-secret"))).status, 400);
});
