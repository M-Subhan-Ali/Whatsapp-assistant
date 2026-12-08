import { test } from "node:test";
import assert from "node:assert/strict";
import { isWithinServiceWindow } from "./window.ts";

const now = new Date("2026-12-08T12:00:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600 * 1000);

test("inside the 24-hour window", () => {
  assert.equal(isWithinServiceWindow(hoursAgo(0), now), true);
  assert.equal(isWithinServiceWindow(hoursAgo(23.9), now), true);
});

test("outside the window or with no inbound message", () => {
  assert.equal(isWithinServiceWindow(hoursAgo(24), now), false);
  assert.equal(isWithinServiceWindow(hoursAgo(30), now), false);
  assert.equal(isWithinServiceWindow(null, now), false);
});
