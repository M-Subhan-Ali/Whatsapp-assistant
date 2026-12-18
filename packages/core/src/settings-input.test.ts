import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ALERT_PREFS,
  isValidEmail,
  normalizePhone,
  parseAlertPrefs,
  validateAlertForm,
  validateBusinessForm,
  validateNewStaffForm,
} from "./settings-input.ts";

test("a good business form is accepted and tidied", () => {
  const r = validateBusinessForm({
    name: "  Karachi   Kitchen ",
    timezone: "Asia/Karachi",
    defaultLanguage: "ur-Latn",
  });
  assert.deepEqual(r, {
    ok: true,
    value: { name: "Karachi Kitchen", timezone: "Asia/Karachi", defaultLanguage: "ur-Latn" },
  });
});

test("a business form with a missing name, odd timezone or unknown language is refused", () => {
  const r = validateBusinessForm({ name: " ", timezone: "Mars/Olympus", defaultLanguage: "xx" });
  assert.ok(!r.ok);
  if (!r.ok) {
    assert.ok(r.errors.name && r.errors.timezone && r.errors.defaultLanguage);
  }
  const long = validateBusinessForm({
    name: "x".repeat(81),
    timezone: "Asia/Karachi",
    defaultLanguage: "en",
  });
  assert.ok(!long.ok && long.errors.name);
  // Not a timezone, even though it looks like one to a careless check.
  assert.ok(
    !validateBusinessForm({ name: "A", timezone: "asia/karachi ", defaultLanguage: "en" }).ok,
  );
});

test("phone numbers are turned into international form", () => {
  assert.equal(normalizePhone("+923001234567"), "+923001234567");
  assert.equal(normalizePhone("03001234567"), "+923001234567");
  assert.equal(normalizePhone("0300 123-4567"), "+923001234567");
  assert.equal(normalizePhone("+92 (300) 123 4567"), "+923001234567");
  assert.equal(normalizePhone("923001234567"), "+923001234567");
  assert.equal(normalizePhone("+447911123456"), "+447911123456");
});

test("things that are not phone numbers are refused", () => {
  for (const bad of [
    "",
    "abc",
    "0300",
    "+0300123456",
    "12345",
    "+1234567890123456",
    "0300-abc",
    "<b>",
  ]) {
    assert.equal(normalizePhone(bad), null, JSON.stringify(bad));
  }
});

test("alert preferences are read with defaults for anything missing or wrong", () => {
  assert.deepEqual(parseAlertPrefs(null), DEFAULT_ALERT_PREFS);
  assert.deepEqual(parseAlertPrefs({}), DEFAULT_ALERT_PREFS);
  assert.deepEqual(
    parseAlertPrefs({ alerts: { newOrders: "yes", phone: 5 } }),
    DEFAULT_ALERT_PREFS,
  );
  assert.deepEqual(
    parseAlertPrefs({
      alerts: { newOrders: false, handoffs: true, dailySummary: true, phone: "+923001234567" },
    }),
    { newOrders: false, handoffs: true, dailySummary: true, phone: "+923001234567" },
  );
});

test("the alert form reads the ticked boxes and the number; unticked means off", () => {
  assert.deepEqual(
    validateAlertForm({ newOrders: "on", dailySummary: "on", phone: "0300 1234567" }),
    {
      ok: true,
      value: { newOrders: true, handoffs: false, dailySummary: true, phone: "+923001234567" },
    },
  );
  const none = validateAlertForm({});
  assert.ok(none.ok && none.value.phone === null && !none.value.newOrders);
  const bad = validateAlertForm({ phone: "call me" });
  assert.ok(!bad.ok && bad.errors.phone);
});

test("emails are checked loosely but safely", () => {
  assert.ok(isValidEmail("a@b.co"));
  assert.ok(!isValidEmail("a b@c.com"));
  assert.ok(!isValidEmail("nobody"));
  assert.ok(!isValidEmail("a@b"));
  assert.ok(!isValidEmail(`${"x".repeat(250)}@b.co`));
});

test("a new staff login needs an email, a role and a strong enough password", () => {
  const good = validateNewStaffForm({
    email: " Sara@Shop.com ",
    role: "staff",
    password: "a-long-good-password",
  });
  assert.deepEqual(good, {
    ok: true,
    value: { email: "Sara@Shop.com", role: "staff", password: "a-long-good-password" },
  });
  const bad = validateNewStaffForm({ email: "nope", role: "admin", password: "short" });
  assert.ok(!bad.ok && bad.errors.email && bad.errors.role && bad.errors.password);
});
