import { test } from "node:test";
import assert from "node:assert/strict";
import { ago, clock, customerLabel, duration, handoffReasonLabel, shorten } from "./format.ts";

const now = new Date("2026-12-09T10:00:00Z");
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);

test("how long ago, in plain words", () => {
  assert.equal(ago(minutesAgo(0), now), "just now");
  assert.equal(ago(new Date(now.getTime() - 59_000), now), "just now");
  assert.equal(ago(minutesAgo(1), now), "1 min ago");
  assert.equal(ago(minutesAgo(59), now), "59 min ago");
  assert.equal(ago(minutesAgo(60), now), "1 h ago");
  assert.equal(ago(minutesAgo(23 * 60 + 59), now), "23 h ago");
  assert.equal(ago(minutesAgo(24 * 60), now), "1 day ago");
  assert.equal(ago(minutesAgo(3 * 24 * 60), now), "3 days ago");
  assert.equal(ago(new Date(now.getTime() + 5 * 60_000), now), "just now"); // clock skew
});

test("a customer is shown by name, or by number when there is no name", () => {
  assert.equal(customerLabel("Ali", "923001234567"), "Ali");
  assert.equal(customerLabel("  Ali  ", "923001234567"), "Ali");
  assert.equal(customerLabel(null, "923001234567"), "+923001234567");
  assert.equal(customerLabel("   ", "923001234567"), "+923001234567");
});

test("times are shown in the business's own timezone", () => {
  assert.equal(clock(new Date("2026-12-09T11:00:00Z"), "Asia/Karachi"), "16:00");
  assert.equal(clock(new Date("2026-12-09T11:00:00Z"), "UTC"), "11:00");
});

test("handoff reasons read as sentences, and unknown ones pass through", () => {
  assert.equal(handoffReasonLabel("refund"), "Refund request");
  assert.equal(handoffReasonLabel("requested_person"), "Asked for a person");
  assert.equal(handoffReasonLabel("something_new"), "something_new");
});

test("long text is cut, short text is not, and whitespace is tidied", () => {
  assert.equal(shorten("hello"), "hello");
  assert.equal(shorten("a\n\n  b   c"), "a b c");
  const long = shorten("x".repeat(500), 50);
  assert.equal(long.length, 50);
  assert.ok(long.endsWith("…"));
});

test("a length of time in plain words", () => {
  assert.equal(duration(0), "under a minute");
  assert.equal(duration(59_000), "under a minute");
  assert.equal(duration(-5000), "under a minute");
  assert.equal(duration(60_000), "1 min");
  assert.equal(duration(12 * 60_000), "12 min");
  assert.equal(duration(60 * 60_000), "1 h");
  assert.equal(duration(25 * 60 * 60_000), "1 day");
  assert.equal(duration(3 * 24 * 60 * 60_000), "3 days");
});
