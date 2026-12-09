import { test } from "node:test";
import assert from "node:assert/strict";
import { detectLanguage, LANGUAGE_RULES } from "./language.ts";

test("detects Urdu script", () => {
  assert.equal(detectLanguage("بریانی کتنے کی ہے؟"), "urdu");
  assert.equal(detectLanguage("مجھے 2 نان چاہیے"), "urdu");
});

test("detects Roman Urdu", () => {
  assert.equal(detectLanguage("biryani kitne ki hai?"), "roman_urdu");
  assert.equal(detectLanguage("mujhe 2 naan chahiye"), "roman_urdu");
  assert.equal(detectLanguage("Assalam o alaikum"), "roman_urdu");
  assert.equal(detectLanguage("acha theek hai"), "roman_urdu");
});

test("detects English", () => {
  assert.equal(detectLanguage("What are your opening hours?"), "english");
  assert.equal(detectLanguage("I want two chicken biryani please"), "english");
});

test("English with a stray Urdu word stays English", () => {
  assert.equal(detectLanguage("Can I get a table for four please bhai"), "english");
});

test("no wording is unknown", () => {
  assert.equal(detectLanguage("👍"), "unknown");
  assert.equal(detectLanguage("12345"), "unknown");
  assert.equal(detectLanguage(""), "unknown");
});

test("rules cover all three languages, register and no mixing", () => {
  assert.match(LANGUAGE_RULES, /Urdu script/);
  assert.match(LANGUAGE_RULES, /Roman Urdu/);
  assert.match(LANGUAGE_RULES, /English/);
  assert.match(LANGUAGE_RULES, /aap/);
  assert.match(LANGUAGE_RULES, /Never mix scripts/);
});
