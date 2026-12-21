import { DAYS, type Day, type WeeklyHours } from "./business-hours.ts";

/**
 * Turns a business's weekly opening hours into real moments on the calendar, which is what booking
 * needs: "is 3 pm next Tuesday inside opening hours?". Opening hours stay the single source of
 * truth for when bookings are possible (see business-hours.ts for the format).
 *
 * A shift belongs to the day it STARTS on, so one running past midnight (18:00 to 02:00) is one
 * interval that ends the next morning. All times are read on the business's own wall clock.
 */

export type Interval = { start: Date; end: Date };

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;

/** "YYYY-MM-DD" -> its year, month and day, or null if it is not a real date. */
function parseDate(date: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const check = new Date(Date.UTC(y, mo - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d
    ? { y, m: mo, d }
    : null;
}

/** How far the zone's clock is ahead of UTC at this instant, in milliseconds. */
function offsetAt(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const shownAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return shownAsUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * The moment the wall clock in `timeZone` shows `minutes` after midnight on `date` (YYYY-MM-DD).
 * `minutes` may be 0 to 1440 (1440 is midnight at the end of the day). Daylight saving is handled:
 * a time that does not exist (the hour skipped in spring) lands just after the jump, and one
 * that happens twice (autumn) is its first occurrence.
 */
export function zonedTime(date: string, minutes: number, timeZone: string): Date {
  const p = parseDate(date);
  if (!p) throw new Error(`not a date: ${date}`);
  const wall = Date.UTC(p.y, p.m - 1, p.d) + minutes * MINUTE;
  // The offset depends on the answer, so settle it in two passes.
  const first = wall - offsetAt(wall, timeZone);
  const second = wall - offsetAt(first, timeZone);
  return new Date(second);
}

/** The calendar date ("YYYY-MM-DD") it is in `timeZone` at this instant. */
export function localDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * Whole minutes since midnight on the business's clock, and at least 1. Used as an alert's "do not
 * repeat" window, so that something is raised once per business day however often it is seen.
 */
export function minutesSinceLocalMidnight(now: Date, timeZone: string): number {
  const midnight = zonedTime(localDate(now, timeZone), 0, timeZone);
  return Math.max(1, Math.ceil((now.getTime() - midnight.getTime()) / MINUTE));
}

/** The date before or after `date`, as YYYY-MM-DD. */
export function addDays(date: string, days: number): string {
  const p = parseDate(date);
  if (!p) throw new Error(`not a date: ${date}`);
  return new Date(Date.UTC(p.y, p.m - 1, p.d) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The Monday on or before this date ("YYYY-MM-DD"): the first day of its week, as owners see it. */
export function weekStart(date: string): string {
  const p = parseDate(date);
  if (!p) throw new Error(`not a date: ${date}`);
  const sinceMonday = (new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay() + 6) % 7;
  return addDays(date, -sinceMonday);
}

/** Is this a real calendar date written YYYY-MM-DD? */
export function isCalendarDate(value: unknown): value is string {
  return typeof value === "string" && parseDate(value) !== null;
}

function dayOf(date: string): Day {
  const p = parseDate(date);
  if (!p) throw new Error(`not a date: ${date}`);
  return DAYS[new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay()]!;
}

function minutesOf(time: string): number {
  const [h, m] = time.split(":");
  return Number(h) * 60 + Number(m);
}

/**
 * The shift that starts on this local date: when the business opens and closes. Empty if it is
 * closed that day. A close before the open runs into the next day; an equal open and close is
 * treated as closed rather than as a 24-hour shift ("00:00" to "24:00" is how to say all day).
 */
export function shiftsStartingOn(hours: WeeklyHours, timeZone: string, date: string): Interval[] {
  const range = hours[dayOf(date)];
  if (!range) return [];
  const open = minutesOf(range[0]);
  const close = minutesOf(range[1]);
  if (open === close) return [];
  const start = zonedTime(date, open, timeZone);
  const end =
    close > open ? zonedTime(date, close, timeZone) : zonedTime(addDays(date, 1), close, timeZone);
  return end > start ? [{ start, end }] : [];
}

/**
 * Does the whole span from `start` to `end` fall inside one opening shift? A booking that starts
 * before opening, or would run past closing, does not fit. Looks at the shift starting that
 * local day and the one before it, which may still be running past midnight.
 */
export function fitsOpeningHours(
  hours: WeeklyHours,
  timeZone: string,
  span: { start: Date; end: Date },
): boolean {
  if (!(span.end > span.start)) return false;
  const day = localDate(span.start, timeZone);
  return [addDays(day, -1), day].some((d) =>
    shiftsStartingOn(hours, timeZone, d).some(
      (shift) => span.start >= shift.start && span.end <= shift.end,
    ),
  );
}

/** How long a service takes up the calendar: its length plus the gap kept after it. */
export function bookingFootprintMinutes(service: {
  durationMinutes: number;
  bufferMinutes: number;
}): { serviceMinutes: number; blockedMinutes: number } {
  return {
    serviceMinutes: service.durationMinutes,
    blockedMinutes: service.durationMinutes + service.bufferMinutes,
  };
}
