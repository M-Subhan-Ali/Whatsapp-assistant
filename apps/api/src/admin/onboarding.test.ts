import { test } from "node:test";
import assert from "node:assert/strict";
import type { ClientSetupRow } from "@app/db";
import { checklistProgress, isReadyToGoLive, setupChecklist } from "./onboarding.ts";

const empty: ClientSetupRow = {
  clientId: "x",
  name: "x",
  slug: "x",
  status: "active",
  phoneNumbers: 0,
  numbersWithToken: 0,
  hasOwnerLogin: false,
  menuItems: 0,
  bookableServices: 0,
  hasOpeningHours: false,
  faqsAndPolicies: 0,
  hasAlertPhone: false,
  hasCostLimit: false,
  hasCustomerMessage: false,
  hasOrder: false,
  numbersUnfinished: 0,
};

const ready: ClientSetupRow = {
  ...empty,
  phoneNumbers: 1,
  numbersWithToken: 1,
  hasOwnerLogin: true,
  menuItems: 12,
  hasOpeningHours: true,
  hasAlertPhone: true,
  hasCostLimit: true,
  hasCustomerMessage: true,
};

const done = (row: ClientSetupRow) =>
  Object.fromEntries(setupChecklist(row).map((i) => [i.key, i.done]));

test("a business with nothing set up has every required step left", () => {
  const items = setupChecklist(empty);
  assert.deepEqual(checklistProgress(items), { done: 0, total: 8 });
  assert.equal(isReadyToGoLive(items), false);
  assert.ok(
    items.every((i) => i.hint.length > 10),
    "every step says what to do",
  );
});

test("a fully set-up business is ready to go live, even without the extras", () => {
  const items = setupChecklist(ready);
  assert.deepEqual(checklistProgress(items), { done: 8, total: 8 });
  assert.equal(isReadyToGoLive(items), true);
  // The recommended steps are still shown as not done, but they do not hold it back.
  assert.equal(done(ready).faq, false);
  assert.equal(done(ready).order, false);
});

test("a business that books services instead of selling a menu counts as having something to answer from", () => {
  assert.equal(done({ ...ready, menuItems: 0, bookableServices: 3 }).knowledge, true);
  assert.equal(done({ ...ready, menuItems: 0, bookableServices: 0 }).knowledge, false);
});

test("a number only counts as fully set up when every number has its own token", () => {
  assert.equal(done({ ...ready, phoneNumbers: 2, numbersWithToken: 1 }).token, false);
  assert.equal(done({ ...ready, phoneNumbers: 2, numbersWithToken: 2 }).token, true);
  assert.equal(done({ ...empty }).token, false, "no number is not a number with a token");
  assert.equal(done({ ...ready, phoneNumbers: 1, numbersWithToken: 0 }).number, true);
});

test("each missing step is reported on its own", () => {
  const missing = (row: ClientSetupRow) =>
    setupChecklist(row)
      .filter((i) => i.required && !i.done)
      .map((i) => i.key);
  assert.deepEqual(missing({ ...ready, hasOwnerLogin: false }), ["owner"]);
  assert.deepEqual(missing({ ...ready, hasOpeningHours: false }), ["hours"]);
  assert.deepEqual(missing({ ...ready, hasAlertPhone: false }), ["alerts"]);
  assert.deepEqual(missing({ ...ready, hasCostLimit: false }), ["limit"]);
  assert.deepEqual(missing({ ...ready, hasCustomerMessage: false }), ["message"]);
  assert.deepEqual(missing({ ...ready, numbersWithToken: 0 }), ["token"]);
});

test("a connection that stopped halfway is called out, not ticked off", () => {
  const stuck = setupChecklist({ ...empty, numbersUnfinished: 1 }).find((i) => i.key === "number")!;
  assert.equal(stuck.done, false);
  assert.match(stuck.hint, /did not finish/);
  const fresh = setupChecklist(empty).find((i) => i.key === "number")!;
  assert.match(fresh.hint, /Embedded Signup/);
});
