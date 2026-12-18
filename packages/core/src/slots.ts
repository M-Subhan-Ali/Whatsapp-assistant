import type { WeeklyHours } from "./business-hours.ts";
import { addDays, localDate, shiftsStartingOn } from "./working-hours.ts";

/**
 * Finding free times for a booking. Pure functions, so every rule is testable without a database.
 *
 * Rules:
 * - A booking must sit entirely inside one opening shift (the service's length, not its gap).
 * - One booking at a time: each existing booking blocks the calendar from its start until its
 *   "blocked until" time, which is its end plus the gap kept after it. A new booking blocks from
 *   its start to its own end plus its own gap. Two bookings clash when those spans overlap, so the
 *   gap of whichever comes first is always respected.
 * - Start times fall on a regular grid counted from when the shift opens (so a shop opening at
 *   09:00 offers 09:00, 09:30, 10:00 ...), and none may be sooner than the notice period from now
 *   or further ahead than the horizon.
 */

/** Time already taken: from a booking's start until its blocked-until moment. */
export type BusyRange = { start: Date; end: Date };

export type Slot = {
  /** When the service would start and end (the gap after it is not included). */
  start: Date;
  end: Date;
  /** The start as the clock on the wall shows it, "HH:MM". */
  time: string;
};

export const SLOT_STEP_MINUTES = 30;
/** A customer cannot book something starting sooner than this from now. */
export const MIN_NOTICE_MINUTES = 30;
/** Nor further ahead than this many days. */
export const MAX_DAYS_AHEAD = 60;

const MINUTE = 60_000;

export type SlotQuery = {
  hours: WeeklyHours;
  timeZone: string;
  /** The local calendar day to look at, "YYYY-MM-DD". */
  date: string;
  now: Date;
  durationMinutes: number;
  bufferMinutes: number;
  busy: BusyRange[];
  stepMinutes?: number;
  minNoticeMinutes?: number;
  maxDaysAhead?: number;
};

/** "HH:MM" on the business's wall clock. */
export function clockTime(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(instant);
}

/** Do two spans share any time? Touching ends (one finishes as the other starts) do not clash. */
export function overlaps(a: BusyRange, b: BusyRange): boolean {
  return a.start < b.end && b.start < a.end;
}

/** Every free start time on one local day, earliest first. */
export function findSlots(q: SlotQuery): Slot[] {
  const step = q.stepMinutes ?? SLOT_STEP_MINUTES;
  const notice = q.minNoticeMinutes ?? MIN_NOTICE_MINUTES;
  const horizon = q.maxDaysAhead ?? MAX_DAYS_AHEAD;
  if (!(q.durationMinutes > 0) || !(step > 0) || q.bufferMinutes < 0) return [];

  const today = localDate(q.now, q.timeZone);
  if (q.date < today || q.date > addDays(today, horizon)) return [];

  const earliest = q.now.getTime() + notice * MINUTE;
  const slots: Slot[] = [];
  // Last night's shift may still be running past midnight into this day.
  for (const day of [addDays(q.date, -1), q.date]) {
    for (const shift of shiftsStartingOn(q.hours, q.timeZone, day)) {
      for (
        let at = shift.start.getTime();
        at + q.durationMinutes * MINUTE <= shift.end.getTime();
        at += step * MINUTE
      ) {
        const start = new Date(at);
        if (at < earliest || localDate(start, q.timeZone) !== q.date) continue;
        const end = new Date(at + q.durationMinutes * MINUTE);
        const blocked = { start, end: new Date(end.getTime() + q.bufferMinutes * MINUTE) };
        if (q.busy.some((b) => overlaps(blocked, b))) continue;
        slots.push({ start, end, time: clockTime(start, q.timeZone) });
      }
    }
  }
  return slots.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/** The first day from `fromDate` onward (up to `days` days) that has a free slot, with its slots. */
export function firstDayWithSlots(
  q: Omit<SlotQuery, "date">,
  fromDate: string,
  days: number,
): { date: string; slots: Slot[] } | null {
  for (let i = 0; i < days; i++) {
    const date = addDays(fromDate, i);
    const slots = findSlots({ ...q, date });
    if (slots.length > 0) return { date, slots };
  }
  return null;
}

/** The free slot starting at exactly this clock time ("HH:MM") on that day, if there is one. */
export function findSlotAt(q: SlotQuery, time: string): Slot | null {
  return findSlots(q).find((s) => s.time === time) ?? null;
}
