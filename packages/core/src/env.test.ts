import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEnv } from "./env.ts";

test("applies defaults", () => {
  const env = loadEnv({ DATABASE_URL: "postgres://x" });
  assert.equal(env.PORT, 3000);
  assert.equal(env.NODE_ENV, "development");
});

test("rejects missing DATABASE_URL", () => {
  assert.throws(() => loadEnv({}), /DATABASE_URL/);
});
