import { test } from "node:test";
import assert from "node:assert/strict";
import { aiDownNotice } from "./fallback.ts";

test("the holding message follows the customer's language", () => {
  assert.match(aiDownNotice("What are your hours?"), /reply soon/);
  assert.match(aiDownNotice("biryani kitne ki hai"), /Humein thori der/);
  assert.match(aiDownNotice("بریانی کتنے کی ہے"), /جلد جواب/);
});

test("with no words, it follows the business default", () => {
  assert.match(aiDownNotice("👍", "en"), /reply soon/);
  assert.match(aiDownNotice("👍", "ur"), /Humein thori der/);
});

test("it never mentions a price, a time or an order", () => {
  for (const text of ["hello", "salam bhai", "مدد"]) {
    const notice = aiDownNotice(text);
    assert.doesNotMatch(notice, /\d/);
    assert.doesNotMatch(notice, /order|rs\b/i);
  }
});
