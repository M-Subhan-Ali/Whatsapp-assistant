import { test } from "node:test";
import assert from "node:assert/strict";
import type { WeeklyHours } from "./business-hours.ts";
import {
  MAX_DAYS_AHEAD,
  clockTime,
  findSlotAt,
  findSlots,
  firstDayWithSlots,
  overlaps,
  type BusyRange,
  type SlotQuery,
} from "./slots.ts";
import { zonedTime } from "./working-hours.ts";

const KHI = "Asia/Karachi"; // UTC+5
const week: WeeklyHours = {
  mon: ["09:00", "12:00"],
  tue: ["09:00", "12:00"],
  wed: null,
  thu: ["18:00", "02:00"], // runs into Friday morning
};
// Sunday 13 Dec 2026, 8 am in Karachi: well before Monday's opening.
const NOW = zonedTime("2026-12-13", 8 * 60, KHI);
const MON = "2026-12-14";
const TUE = "2026-12-15";

const query = (over: Partial<SlotQuery> = {}): SlotQuery => ({
  hours: week,
  timeZone: KHI,
  date: MON,
  now: NOW,
  durationMinutes: 60,
  bufferMinutes: 0,
  busy: [],
  ...over,
});
const times = (q: SlotQuery) => findSlots(q).map((s) => s.time);
const at = (date: string, hhmm: string) =>
  zonedTime(date, Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)), KHI);
const taken = (date: string, from: string, to: string): BusyRange => ({
  start: at(date, from),
  end: at(date, to),
});

test("an empty day offers every half hour where the whole service still fits", () => {
  // Open 09:00 to 12:00, a 60-minute service: the last start is 11:00.
  assert.deepEqual(times(query()), ["09:00", "09:30", "10:00", "10:30", "11:00"]);
});

test("a shorter service fits later, a longer one has fewer choices", () => {
  assert.deepEqual(times(query({ durationMinutes: 30 })).at(-1), "11:30");
  assert.deepEqual(times(query({ durationMinutes: 150 })), ["09:00", "09:30"]);
  assert.deepEqual(times(query({ durationMinutes: 181 })), []);
});

test("closed days and days outside the horizon have no slots", () => {
  assert.deepEqual(times(query({ date: "2026-12-16" })), []); // Wednesday, closed
  assert.deepEqual(times(query({ date: "2026-12-12" })), []); // yesterday
  assert.deepEqual(
    times(
      query({ date: "2027-03-01", hours: { mon: ["09:00", "17:00"], tue: ["09:00", "17:00"] } }),
    ),
    [],
  ); // beyond 60 days
});

test("an existing booking removes the times that would clash with it", () => {
  const busy = [taken(MON, "10:00", "11:00")];
  // A 60-minute service cannot start 09:30 (runs to 10:30), 10:00 or 10:30; 09:00 and 11:00 fit.
  assert.deepEqual(times(query({ busy })), ["09:00", "11:00"]);
});

test("a booking may start exactly when another ends", () => {
  const busy = [taken(MON, "09:00", "10:00")];
  assert.equal(times(query({ busy }))[0], "10:00");
  assert.equal(overlaps(taken(MON, "09:00", "10:00"), taken(MON, "10:00", "11:00")), false);
  assert.equal(overlaps(taken(MON, "09:00", "10:01"), taken(MON, "10:00", "11:00")), true);
});

test("the gap after a new booking is kept free before the next one", () => {
  // A 30-minute service with a 30-minute gap needs 60 minutes clear from its start.
  const busy = [taken(MON, "10:00", "11:00")];
  const q = query({ durationMinutes: 30, bufferMinutes: 30, busy });
  // 09:00 is blocked until 10:00 (touches, fine); 09:30 would be blocked until 10:30: clash.
  assert.deepEqual(times(q).slice(0, 3), ["09:00", "11:00", "11:30"]);
});

test("the gap after an existing booking is kept free before a new one", () => {
  // The existing booking already includes its own gap in its blocked-until time (10:00 to 10:30).
  const busy = [taken(MON, "09:00", "10:30")];
  const q = query({ durationMinutes: 30, bufferMinutes: 0, busy });
  assert.equal(times(q)[0], "10:30");
});

test("the last booking of the day does not lose its slot to its own gap", () => {
  // 11:00 to 12:00 fits opening hours; its 30-minute gap runs past closing, which does not matter.
  const q = query({ durationMinutes: 60, bufferMinutes: 30 });
  assert.equal(times(q).at(-1), "11:00");
});

test("nothing can start sooner than the notice period from now", () => {
  const nine = at(MON, "09:00");
  const q = query({ now: new Date(nine.getTime() - 10 * 60_000), date: MON });
  // 10 minutes before 09:00 with a 30-minute notice: 09:00 is too soon, 09:30 is the first.
  assert.equal(times(q)[0], "09:30");
  const later = query({ now: at(MON, "10:15"), date: MON });
  assert.equal(times(later)[0], "11:00");
  assert.deepEqual(times(query({ now: at(MON, "12:00"), date: MON })), []);
});

test("a shift past midnight offers its after-midnight times on the next day", () => {
  // Thursday 18:00 to 02:00. On Thursday: 18:00 ... 00:30 would not fit one-hour; Friday morning gets 00:00 and 01:00.
  const thu = times(query({ date: "2026-12-17" }));
  assert.equal(thu[0], "18:00");
  assert.equal(thu.at(-1), "23:30");
  const fri = times(query({ date: "2026-12-18" }));
  assert.deepEqual(fri, ["00:00", "00:30", "01:00"]);
});

test("the grid follows the shift's opening time", () => {
  const q = query({ hours: { mon: ["09:15", "11:15"] }, durationMinutes: 30 });
  assert.deepEqual(times(q), ["09:15", "09:45", "10:15", "10:45"]);
});

test("nonsense input gives no slots rather than an error", () => {
  assert.deepEqual(times(query({ durationMinutes: 0 })), []);
  assert.deepEqual(times(query({ durationMinutes: -5 })), []);
  assert.deepEqual(times(query({ bufferMinutes: -1 })), []);
});

test("slots carry the start, the end of the service, and the wall-clock time", () => {
  const [first] = findSlots(query({ durationMinutes: 45 }));
  assert.equal(first!.start.toISOString(), "2026-12-14T04:00:00.000Z");
  assert.equal(first!.end.toISOString(), "2026-12-14T04:45:00.000Z");
  assert.equal(first!.time, "09:00");
  assert.equal(clockTime(first!.start, KHI), "09:00");
});

test("the next day with a free slot is found, skipping closed or full days", () => {
  // Monday full, Tuesday free.
  const full = [taken(MON, "09:00", "12:00")];
  const found = firstDayWithSlots(
    { ...query({ busy: full }), date: undefined } as Omit<SlotQuery, "date">,
    MON,
    7,
  );
  assert.equal(found?.date, TUE);
  assert.equal(found?.slots[0]?.time, "09:00");
  assert.equal(
    firstDayWithSlots({ ...query(), hours: {} } as Omit<SlotQuery, "date">, MON, 7),
    null,
  );
});

test("a requested time is accepted only if it is genuinely free", () => {
  const busy = [taken(MON, "10:00", "11:00")];
  const q = query({ busy });
  assert.ok(findSlotAt(q, "09:00"));
  assert.equal(findSlotAt(q, "10:00"), null); // taken
  assert.equal(findSlotAt(q, "10:15"), null); // not on the grid
  assert.equal(findSlotAt(q, "13:00"), null); // closed
});

test("the booking horizon is respected on its last day", () => {
  const today = "2026-12-13";
  const hours: WeeklyHours = Object.fromEntries(
    ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((d) => [d, ["09:00", "17:00"]]),
  );
  const last = new Date(Date.UTC(2026, 11, 13 + MAX_DAYS_AHEAD)).toISOString().slice(0, 10);
  const over = new Date(Date.UTC(2026, 11, 13 + MAX_DAYS_AHEAD + 1)).toISOString().slice(0, 10);
  assert.ok(findSlots(query({ hours, date: last })).length > 0, today);
  assert.equal(findSlots(query({ hours, date: over })).length, 0);
});
