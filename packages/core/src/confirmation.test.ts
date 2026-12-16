import { test } from "node:test";
import assert from "node:assert/strict";
import { isExplicitYes } from "./confirmation.ts";

test("accepts clear agreement in English, Roman Urdu and Urdu", () => {
  for (const t of [
    "yes",
    "Yes!",
    "YES please",
    "ok",
    "okay done",
    "confirm",
    "confirmed",
    "sure, go ahead",
    "haan",
    "Haan ji",
    "ji",
    "ji bilkul",
    "theek hai",
    "ok kar do",
    "confirm kardo",
    "👍",
    "✅",
    "جی",
    "ہاں",
    "ہاں جی",
    "ٹھیک ہے",
    "بالکل",
    "کنفرم",
  ]) {
    assert.equal(isExplicitYes(t), true, t);
  }
});

test("rejects refusals, changes and questions", () => {
  for (const t of [
    "no",
    "nahi",
    "nahin chahiye",
    "cancel",
    "wait",
    "yes but remove the naan",
    "haan lekin raita nahi",
    "ok but how long will it take",
    "change the biryani to beef",
    "kitne ka hua?",
    "total kya hai",
    "not yet",
    "نہیں",
    "ruko",
  ]) {
    assert.equal(isExplicitYes(t), false, t);
  }
});

test("rejects empty, filler-only and long messages", () => {
  for (const t of ["", "   ", "please", "kar do", "👋", "12345"]) {
    assert.equal(isExplicitYes(t), false, t);
  }
  assert.equal(isExplicitYes("yes yes yes yes yes yes yes"), false);
});

test("a sentence that merely contains yes is not a confirmation", () => {
  assert.equal(isExplicitYes("yes I would like to add one more karahi"), false);
  assert.equal(isExplicitYes("ok send me the menu again"), false);
});
