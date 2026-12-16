import { test } from "node:test";
import assert from "node:assert/strict";
import { checkReply, extractAmountsMinor } from "./guardrails.ts";

const known = new Set([45000, 4000, 106000, 15000]);
const base = { knownAmountsMinor: known, handedOffBeforeTurn: false };

test("extracts amounts in the common ways customers and bots write them", () => {
  assert.deepEqual(extractAmountsMinor("Biryani is Rs 450"), [45000]);
  assert.deepEqual(extractAmountsMinor("Total: Rs. 1,060"), [106000]);
  assert.deepEqual(extractAmountsMinor("PKR 2500 only"), [250000]);
  assert.deepEqual(extractAmountsMinor("450 rupees"), [45000]);
  assert.deepEqual(extractAmountsMinor("450 rupay ka hai"), [45000]);
  assert.deepEqual(extractAmountsMinor("Rs 125.50"), [12550]);
  assert.deepEqual(extractAmountsMinor("۴۵۰ روپے"), []); // Urdu digits are not parsed
  assert.deepEqual(extractAmountsMinor("450 روپے"), [45000]);
});

test("plain numbers that are not money are ignored", () => {
  assert.deepEqual(extractAmountsMinor("2 plate biryani, 4 naan, order #1234"), []);
  assert.deepEqual(extractAmountsMinor("Open 12:00 to 23:30"), []);
});

test("a reply quoting known prices is sent unchanged", () => {
  const res = checkReply({
    ...base,
    text: "  2 x Chicken Biryani = Rs 1,060 total. Delivery Rs 150.  ",
  });
  assert.deepEqual(res, {
    action: "send",
    text: "2 x Chicken Biryani = Rs 1,060 total. Delivery Rs 150.",
  });
});

test("a price that no tool or menu entry returned is rejected", () => {
  const res = checkReply({ ...base, text: "Biryani is Rs 400 today" });
  assert.equal(res.action, "retry");
  if (res.action === "retry") assert.match(res.problems[0]!, /Rs 400/);
});

test("an invented discount total is caught even next to correct prices", () => {
  const res = checkReply({ ...base, text: "Biryani Rs 450, total Rs 900 after discount" });
  assert.equal(res.action, "retry");
});

test("replies with no prices are fine", () => {
  assert.equal(checkReply({ ...base, text: "Salam! Kya chahiye?" }).action, "send");
});

test("a reply that is too long must be shortened", () => {
  const long = checkReply({ ...base, text: "a".repeat(701) });
  assert.equal(long.action, "retry");
  const lines = checkReply({ ...base, text: Array.from({ length: 13 }, () => "line").join("\n") });
  assert.equal(lines.action, "retry");
  const ok = checkReply({ ...base, text: Array.from({ length: 12 }, () => "line").join("\n") });
  assert.equal(ok.action, "send");
});

test("a chat that was already with a human gets no reply at all", () => {
  const res = checkReply({ ...base, text: "Hello!", handedOffBeforeTurn: true });
  assert.deepEqual(res, { action: "silent" });
});

test("both problems are reported together", () => {
  const res = checkReply({ ...base, text: `Rs 999 ${"x".repeat(800)}` });
  assert.equal(res.action, "retry");
  if (res.action === "retry") assert.equal(res.problems.length, 2);
});
