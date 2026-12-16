import { test } from "node:test";
import assert from "node:assert/strict";
import {
  describeNextOpen,
  describeOpenStatus,
  getOpenStatus,
  ordersBlockedNotice,
  parseWeeklyHours,
  type WeeklyHours,
} from "./business-hours.ts";

const KHI = "Asia/Karachi"; // UTC+5, no daylight saving
// 2026-12-09 is a Wednesday. Karachi time = UTC + 5h.
const at = (iso: string) => new Date(iso);

const restaurant: WeeklyHours = {
  mon: ["12:00", "23:30"],
  tue: ["12:00", "23:30"],
  wed: ["12:00", "23:30"],
  thu: ["12:00", "23:30"],
  fri: ["14:30", "23:30"],
  sat: ["12:00", "23:30"],
  sun: ["12:00", "23:30"],
};

test("open during the day, with the closing time", () => {
  // Wed 15:00 in Karachi
  assert.deepEqual(getOpenStatus(restaurant, KHI, at("2026-12-09T10:00:00Z")), {
    open: true,
    closesAt: "23:30",
  });
});

test("closed in the morning, opens today", () => {
  // Wed 09:00 in Karachi
  const s = getOpenStatus(restaurant, KHI, at("2026-12-09T04:00:00Z"));
  assert.deepEqual(s, { open: false, next: { day: "wed", time: "12:00", daysAway: 0 } });
});

test("the closing minute itself is closed, the opening minute is open", () => {
  assert.equal(getOpenStatus(restaurant, KHI, at("2026-12-09T18:30:00Z")).open, false); // 23:30
  assert.equal(getOpenStatus(restaurant, KHI, at("2026-12-09T18:29:00Z")).open, true); // 23:29
  assert.equal(getOpenStatus(restaurant, KHI, at("2026-12-09T07:00:00Z")).open, true); // 12:00
  assert.equal(getOpenStatus(restaurant, KHI, at("2026-12-09T06:59:00Z")).open, false); // 11:59
});

test("after closing, the next opening is tomorrow", () => {
  // Wed 23:45 in Karachi
  const s = getOpenStatus(restaurant, KHI, at("2026-12-09T18:45:00Z"));
  assert.deepEqual(s, { open: false, next: { day: "thu", time: "12:00", daysAway: 1 } });
});

test("Friday opens later, after Jumma", () => {
  // Fri 2026-12-11, 13:00 in Karachi
  const s = getOpenStatus(restaurant, KHI, at("2026-12-11T08:00:00Z"));
  assert.deepEqual(s, { open: false, next: { day: "fri", time: "14:30", daysAway: 0 } });
});

test("uses the business timezone, not the server's", () => {
  // 20:00 UTC is 01:00 Thursday in Karachi (closed) but 15:00 Wednesday in New York (open).
  const hours: WeeklyHours = { wed: ["12:00", "22:00"], thu: ["12:00", "22:00"] };
  assert.equal(getOpenStatus(hours, KHI, at("2026-12-09T20:00:00Z")).open, false);
  assert.equal(getOpenStatus(hours, "America/New_York", at("2026-12-09T20:00:00Z")).open, true);
});

test("a closed day is skipped when looking for the next opening", () => {
  const hours: WeeklyHours = { ...restaurant, thu: null };
  // Wed 23:45 -> Thursday is closed, so Friday
  const s = getOpenStatus(hours, KHI, at("2026-12-09T18:45:00Z"));
  assert.deepEqual(s, { open: false, next: { day: "fri", time: "14:30", daysAway: 2 } });
});

test("a shift that runs past midnight stays open after 00:00", () => {
  const night: WeeklyHours = { wed: ["18:00", "02:00"], thu: ["18:00", "02:00"] };
  // Wed 23:00 open
  assert.deepEqual(getOpenStatus(night, KHI, at("2026-12-09T18:00:00Z")), {
    open: true,
    closesAt: "02:00",
  });
  // Thu 01:00 still open (Wednesday's shift)
  assert.equal(getOpenStatus(night, KHI, at("2026-12-09T20:00:00Z")).open, true);
  // Thu 03:00 closed
  assert.equal(getOpenStatus(night, KHI, at("2026-12-09T22:00:00Z")).open, false);
});

test("a business with no open days never opens", () => {
  assert.deepEqual(getOpenStatus({}, KHI, at("2026-12-09T10:00:00Z")), { open: false, next: null });
});

test("parses the hours item and rejects broken data", () => {
  assert.deepEqual(parseWeeklyHours({ week: { mon: ["12:00", "23:30"], tue: null } })?.mon, [
    "12:00",
    "23:30",
  ]);
  assert.equal(parseWeeklyHours({ week: { mon: ["12:00", "23:30"] } })?.tue, null);
  assert.equal(parseWeeklyHours({})?.mon, undefined);
  assert.equal(parseWeeklyHours(null), null);
  assert.equal(parseWeeklyHours({ week: { mon: ["noon", "late"] } })?.mon, null);
  assert.equal(parseWeeklyHours({ week: { mon: ["25:00", "26:00"] } })?.mon, null);
});

test("describes the next opening in plain words", () => {
  assert.equal(describeNextOpen({ day: "wed", time: "12:00", daysAway: 0 }), "today at 12:00");
  assert.equal(describeNextOpen({ day: "thu", time: "12:00", daysAway: 1 }), "tomorrow at 12:00");
  assert.equal(describeNextOpen({ day: "fri", time: "14:30", daysAway: 2 }), "on Friday at 14:30");
});

test("orders are blocked when closed unless the owner accepts advance orders", () => {
  const closed = getOpenStatus(restaurant, KHI, at("2026-12-09T18:45:00Z"));
  assert.match(ordersBlockedNotice(closed, "info_only")!, /opens tomorrow at 12:00/);
  assert.equal(ordersBlockedNotice(closed, "take_orders"), null);
  const open = getOpenStatus(restaurant, KHI, at("2026-12-09T10:00:00Z"));
  assert.equal(ordersBlockedNotice(open, "info_only"), null);
});

test("the prompt line tells the model what to do when closed", () => {
  const closed = getOpenStatus(restaurant, KHI, at("2026-12-09T18:45:00Z"));
  assert.match(
    describeOpenStatus(closed, "info_only"),
    /CLOSED now.*Do not start, change or confirm/,
  );
  assert.match(describeOpenStatus(closed, "take_orders"), /accepted now for when/);
  const open = getOpenStatus(restaurant, KHI, at("2026-12-09T10:00:00Z"));
  assert.equal(
    describeOpenStatus(open, "info_only"),
    "Business status: OPEN now, closes at 23:30.",
  );
});
