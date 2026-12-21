import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWaRateCard, waMessageCostMicros } from "./wa-rates.ts";

test("no rates set means no rate card, not an error", () => {
  assert.equal(parseWaRateCard(undefined), null);
  assert.equal(parseWaRateCard(""), null);
  assert.equal(parseWaRateCard("   "), null);
  assert.equal(parseWaRateCard("{}"), null);
});

test("a rate card is read from JSON, in dollars per message", () => {
  const card = parseWaRateCard('{"utility": 0.0053, "marketing": 0.0107, "authentication": 0}');
  assert.deepEqual(card, { utility: 0.0053, marketing: 0.0107, authentication: 0 });
});

test("a typo is caught at startup instead of becoming a wrong bill", () => {
  for (const bad of [
    "not json",
    "[0.005]",
    "0.005",
    '{"utility": "0.005"}',
    '{"utility": -1}',
    '{"utility": null}',
    '{"Utility Rate": 0.005}',
    '{"utility": 1e999}',
  ]) {
    assert.throws(() => parseWaRateCard(bad), /WHATSAPP_RATES_USD/, bad);
  }
});

test("a message costs the rate for its category, in millionths of a dollar", () => {
  const card = { utility: 0.0053, marketing: 0.0107 };
  assert.equal(waMessageCostMicros("utility", card), 5300);
  assert.equal(waMessageCostMicros("MARKETING", card), 10700);
  assert.equal(waMessageCostMicros("utility", { utility: 0 }), 0);
});

test("with no rate for it, the cost is unknown rather than zero or guessed", () => {
  const card = { utility: 0.0053 };
  assert.equal(waMessageCostMicros("marketing", card), null);
  assert.equal(waMessageCostMicros(undefined, card), null);
  assert.equal(waMessageCostMicros("utility", null), null);
});
