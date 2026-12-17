import { test } from "node:test";
import assert from "node:assert/strict";
import { voiceNotice, type VoiceProblem } from "./voice-notices.ts";

const problems: VoiceProblem[] = ["unclear", "unsupported_format", "too_long", "unavailable"];

test("every problem has a notice in both languages, and they differ", () => {
  for (const p of problems) {
    const ru = voiceNotice(p);
    const en = voiceNotice(p, { businessDefaultLanguage: "en" });
    assert.ok(ru.length > 10 && en.length > 10, p);
    assert.notEqual(ru, en, p);
  }
});

test("the customer's earlier typed language decides, over the business default", () => {
  assert.match(
    voiceNotice("unclear", {
      lastTypedText: "What are your hours?",
      businessDefaultLanguage: "ur",
    }),
    /couldn't hear/,
  );
  assert.match(
    voiceNotice("unclear", {
      lastTypedText: "biryani kitne ki hai",
      businessDefaultLanguage: "en",
    }),
    /saaf sunai nahi/,
  );
});

test("an Urdu-script customer gets Roman Urdu", () => {
  assert.match(voiceNotice("unclear", { lastTypedText: "بریانی کتنے کی ہے" }), /saaf sunai nahi/);
});

test("with nothing typed yet, the business default decides", () => {
  assert.match(voiceNotice("too_long", { businessDefaultLanguage: "en" }), /too long/);
  assert.match(voiceNotice("too_long", { businessDefaultLanguage: "ur" }), /lambi/);
  assert.match(voiceNotice("too_long"), /lambi/);
});

test("the notices ask for a next step and never promise anything", () => {
  for (const p of problems) {
    for (const text of [voiceNotice(p), voiceNotice(p, { businessDefaultLanguage: "en" })]) {
      assert.doesNotMatch(text, /\d/);
      assert.doesNotMatch(text, /order|price|rs\b/i);
    }
  }
});
