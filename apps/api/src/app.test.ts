import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.ts";

const app = createApp({ verifyToken: "secret-token" });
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
