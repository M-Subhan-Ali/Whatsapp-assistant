import { test } from "node:test";
import assert from "node:assert/strict";
import type { WeeklyHours } from "./business-hours.ts";
import {
  addDays,
  isCalendarDate,
  bookingFootprintMinutes,
  fitsOpeningHours,
  localDate,
  minutesSinceLocalMidnight,
  shiftsStartingOn,
  weekStart,
  zonedTime,
} from "./working-hours.ts";

const KHI = "Asia/Karachi"; // UTC+5, no daylight saving
const NY = "America/New_York"; // UTC-5 in winter, UTC-4 in summer

const week: WeeklyHours = {
  mon: ["09:00", "17:00"],
  tue: ["09:00", "17:00"],
  wed: ["09:00", "13:00"],
  thu: null,
  fri: ["18:00", "02:00"], // runs past midnight into Saturday
  sat: ["00:00", "24:00"], // all day
  sun: null,
};
const iso = (d: Date) => d.toISOString();

test("a local time becomes the right moment in the business's timezone", () => {
  assert.equal(iso(zonedTime("2026-12-14", 9 * 60, KHI)), "2026-12-14T04:00:00.000Z");
  assert.equal(iso(zonedTime("2026-12-14", 0, KHI)), "2026-12-13T19:00:00.000Z");
  assert.equal(iso(zonedTime("2026-12-14", 24 * 60, KHI)), "2026-12-14T19:00:00.000Z");
});

test("daylight saving moves the offset, so 9 am New York is a different UTC hour in summer", () => {
  assert.equal(iso(zonedTime("2026-01-15", 9 * 60, NY)), "2026-01-15T14:00:00.000Z"); // UTC-5
  assert.equal(iso(zonedTime("2026-07-15", 9 * 60, NY)), "2026-07-15T13:00:00.000Z"); // UTC-4
});

test("the day the clocks jump forward still gives the right instants", () => {
  // 8 March 2026: 2:00 am New York becomes 3:00 am. 1:30 am is still UTC-5; 3:30 am is UTC-4.
  assert.equal(iso(zonedTime("2026-03-08", 90, NY)), "2026-03-08T06:30:00.000Z");
  assert.equal(iso(zonedTime("2026-03-08", 3 * 60 + 30, NY)), "2026-03-08T07:30:00.000Z");
  // The next midnight is a 23-hour day later.
  assert.equal(iso(zonedTime("2026-03-09", 0, NY)), "2026-03-09T04:00:00.000Z");
});

test("the local date of an instant follows the business's clock, not UTC's", () => {
  assert.equal(localDate(new Date("2026-12-14T20:00:00Z"), KHI), "2026-12-15"); // 1 am next day
  assert.equal(localDate(new Date("2026-12-14T20:00:00Z"), NY), "2026-12-14");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
});

test("a normal day is one shift, a closed day has none", () => {
  const mon = shiftsStartingOn(week, KHI, "2026-12-14"); // a Monday
  assert.equal(mon.length, 1);
  assert.equal(iso(mon[0]!.start), "2026-12-14T04:00:00.000Z");
  assert.equal(iso(mon[0]!.end), "2026-12-14T12:00:00.000Z");
  assert.deepEqual(shiftsStartingOn(week, KHI, "2026-12-17"), []); // Thursday
  assert.deepEqual(shiftsStartingOn(week, KHI, "2026-12-20"), []); // Sunday
});

test("a shift past midnight ends the next morning", () => {
  const fri = shiftsStartingOn(week, KHI, "2026-12-18")[0]!;
  assert.equal(iso(fri.start), "2026-12-18T13:00:00.000Z"); // 18:00 Karachi
  assert.equal(iso(fri.end), "2026-12-18T21:00:00.000Z"); // 02:00 Saturday Karachi
});

test("open and close at the same time means closed, and 00:00 to 24:00 means all day", () => {
  assert.deepEqual(shiftsStartingOn({ mon: ["09:00", "09:00"] }, KHI, "2026-12-14"), []);
  const sat = shiftsStartingOn(week, KHI, "2026-12-19")[0]!;
  assert.equal(sat.end.getTime() - sat.start.getTime(), 24 * 3_600_000);
});

const span = (date: string, from: string, to: string, tz = KHI) => ({
  start: zonedTime(date, Number(from.slice(0, 2)) * 60 + Number(from.slice(3)), tz),
  end: zonedTime(date, Number(to.slice(0, 2)) * 60 + Number(to.slice(3)), tz),
});

test("a booking fits only if all of it is inside opening hours", () => {
  assert.equal(fitsOpeningHours(week, KHI, span("2026-12-14", "09:00", "10:00")), true);
  assert.equal(fitsOpeningHours(week, KHI, span("2026-12-14", "16:00", "17:00")), true); // ends at closing
  assert.equal(fitsOpeningHours(week, KHI, span("2026-12-14", "16:30", "17:30")), false); // runs past closing
  assert.equal(fitsOpeningHours(week, KHI, span("2026-12-14", "08:30", "09:30")), false); // starts before opening
  assert.equal(fitsOpeningHours(week, KHI, span("2026-12-17", "10:00", "11:00")), false); // closed Thursday
  assert.equal(fitsOpeningHours(week, KHI, span("2026-12-16", "12:00", "13:30")), false); // Wednesday closes at 13:00
});

test("a booking can sit inside last night's shift that ran past midnight", () => {
  // Friday 18:00 to Saturday 02:00. 00:30 to 01:30 on Saturday is inside it (and Saturday is also
  // open all day), so use the Sunday-morning edge instead: Saturday's all-day shift ends at midnight.
  assert.equal(
    fitsOpeningHours(
      { fri: ["18:00", "02:00"], sat: null },
      KHI,
      span("2026-12-19", "00:30", "01:30"),
    ),
    true,
  );
  assert.equal(
    fitsOpeningHours(
      { fri: ["18:00", "02:00"], sat: null },
      KHI,
      span("2026-12-19", "01:30", "02:30"),
    ),
    false,
  );
});

test("a nonsense span never fits", () => {
  const s = span("2026-12-14", "10:00", "10:00");
  assert.equal(fitsOpeningHours(week, KHI, s), false);
  assert.equal(
    fitsOpeningHours(week, KHI, { start: s.end, end: new Date(s.start.getTime() - 1) }),
    false,
  );
});

test("the daylight-saving day does not fool the opening-hours check", () => {
  const hours: WeeklyHours = { sun: ["09:00", "17:00"] };
  // Sunday 8 March 2026 in New York is the 23-hour day: 9 am to 5 pm is only 8 real hours either way.
  assert.equal(fitsOpeningHours(hours, NY, span("2026-03-08", "09:00", "10:00", NY)), true);
  assert.equal(fitsOpeningHours(hours, NY, span("2026-03-08", "16:30", "17:30", NY)), false);
});

test("a service takes up its length plus the gap kept after it", () => {
  assert.deepEqual(bookingFootprintMinutes({ durationMinutes: 45, bufferMinutes: 15 }), {
    serviceMinutes: 45,
    blockedMinutes: 60,
  });
  assert.equal(
    bookingFootprintMinutes({ durationMinutes: 30, bufferMinutes: 0 }).blockedMinutes,
    30,
  );
});

test("a bad date is refused rather than guessed at", () => {
  assert.throws(() => zonedTime("2026-02-30", 0, KHI));
  assert.throws(() => shiftsStartingOn(week, KHI, "tomorrow"));
});

test("a week starts on Monday, whichever day of it you start from", () => {
  // 14 December 2026 is a Monday.
  for (const day of ["2026-12-14", "2026-12-15", "2026-12-17", "2026-12-20"]) {
    assert.equal(weekStart(day), "2026-12-14", day);
  }
  assert.equal(weekStart("2026-12-21"), "2026-12-21");
  // Across a month and a year boundary.
  assert.equal(weekStart("2027-01-01"), "2026-12-28");
  assert.equal(weekStart("2026-03-01"), "2026-02-23");
  assert.throws(() => weekStart("not a date"));
});

test("only real calendar dates are accepted from a web address", () => {
  assert.equal(isCalendarDate("2026-12-14"), true);
  for (const bad of [
    "2026-02-30",
    "2026-13-01",
    "14-12-2026",
    "",
    "2026-12-14T00:00",
    null,
    undefined,
    20261214,
  ]) {
    assert.equal(isCalendarDate(bad), false, String(bad));
  }
});

test("minutes since the business's own midnight, never less than one", () => {
  // 15:00 in Karachi is 10:00 UTC.
  assert.equal(minutesSinceLocalMidnight(new Date("2026-12-10T10:00:00Z"), KHI), 15 * 60);
  // 19:30 UTC is 00:30 the next day in Karachi: half an hour into a new business day.
  assert.equal(minutesSinceLocalMidnight(new Date("2026-12-10T19:30:00Z"), KHI), 30);
  // Exactly at midnight, and a second past it, still give a window of at least a minute.
  assert.equal(minutesSinceLocalMidnight(new Date("2026-12-10T19:00:00Z"), KHI), 1);
  assert.equal(minutesSinceLocalMidnight(new Date("2026-12-10T19:00:01Z"), KHI), 1);
  // The same instant is a different amount of day elsewhere.
  assert.equal(minutesSinceLocalMidnight(new Date("2026-12-10T10:00:00Z"), NY), 5 * 60);
  // On the day clocks jump forward, the day is only 23 hours, and 11 am has had 10 of them.
  assert.equal(minutesSinceLocalMidnight(new Date("2026-03-08T15:00:00Z"), NY), 11 * 60 - 60);
});
