import { test } from "node:test";
import assert from "node:assert/strict";
import { createLogger } from "./logger.ts";
import { initSentry } from "./sentry.ts";

test("logger writes JSON with service and redacts secrets", () => {
  const lines: string[] = [];
  const log = createLogger({ service: "api" }, { write: (s: string) => void lines.push(s) });
  log.info({ accessToken: "secret", orderId: 7 }, "order created");
  const entry = JSON.parse(lines[0]!);
  assert.equal(entry.service, "api");
  assert.equal(entry.msg, "order created");
  assert.equal(entry.orderId, 7);
  assert.equal(entry.accessToken, "[redacted]");
});

test("initSentry is a no-op without a DSN", () => {
  assert.equal(initSentry({ service: "api" }), false);
});
