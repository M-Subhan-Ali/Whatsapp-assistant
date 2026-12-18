import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BOOKING_REMINDER_TEMPLATES,
  REMINDER_LEAD_MINUTES,
  REMINDER_MIN_BOOKED_AHEAD_MINUTES,
  reminderWhen,
} from "./booking-reminder-templates.ts";
import { renderAlertTemplate } from "./owner-alert-templates.ts";

test("the reminder reads naturally once filled in", () => {
  const text = renderAlertTemplate(BOOKING_REMINDER_TEMPLATES.en, [
    "Glow Salon",
    "Haircut",
    "Monday 14 December, 10:00",
  ]);
  assert.equal(
    text,
    "Reminder from Glow Salon: your Haircut is booked for Monday 14 December, 10:00. Reply here if you need to change or cancel.",
  );
  const ur = renderAlertTemplate(BOOKING_REMINDER_TEMPLATES.ur, [
    "Glow",
    "Haircut",
    "Monday 14 December, 10:00",
  ]);
  assert.ok(ur.includes("Glow") && ur.includes("Haircut") && !ur.includes("{{"));
});

test("both languages have three values and neither starts or ends with one, as Meta requires", () => {
  for (const t of Object.values(BOOKING_REMINDER_TEMPLATES)) {
    const found = [...t.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
    assert.deepEqual(found, [1, 2, 3], t.language);
    assert.match(t.name, /^[a-z_]+$/);
    assert.ok(!t.body.startsWith("{{") && !/\}\}$/.test(t.body), t.language);
  }
  assert.equal(BOOKING_REMINDER_TEMPLATES.en.name, BOOKING_REMINDER_TEMPLATES.ur.name);
});

test("a reminder is sent once the booking is within hours, and not for one made just before", () => {
  assert.ok(REMINDER_LEAD_MINUTES > 0);
  assert.ok(REMINDER_MIN_BOOKED_AHEAD_MINUTES > REMINDER_LEAD_MINUTES);
});

test("the day and time are shown on the business's own clock", () => {
  const start = new Date("2026-12-14T05:00:00Z"); // 10:00 in Karachi
  assert.equal(reminderWhen(start, "Asia/Karachi"), "Monday 14 December, 10:00");
  assert.equal(reminderWhen(start, "America/New_York"), "Monday 14 December, 00:00");
  assert.equal(
    reminderWhen(new Date("2026-12-14T23:30:00Z"), "Asia/Karachi"),
    "Tuesday 15 December, 04:30",
  );
});
