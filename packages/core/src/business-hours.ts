/**
 * Opening hours. A business stores its week as { mon: ["12:00", "23:30"], ..., sun: null }.
 * A closing time earlier than the opening time means the shift runs past midnight
 * (["18:00", "02:00"] is open 18:00 to 02:00 the next morning). A missing or null day is closed.
 * Times are the business's local time, so the clock is read in its timezone, not the server's.
 */

export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Day = (typeof DAYS)[number];

export type WeeklyHours = Partial<Record<Day, [string, string] | null>>;

export type OpenStatus =
  | { open: true; closesAt: string }
  | { open: false; next: { day: Day; time: string; daysAway: number } | null };

const DAY_NAMES: Record<Day, string> = {
  sun: "Sunday",
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
};

function toMinutes(time: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return null;
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  return Number(m[2]) < 60 && minutes <= 24 * 60 ? minutes : null;
}

/** Reads the `week` object of an hours knowledge item. Returns null when it is unusable. */
export function parseWeeklyHours(data: unknown): WeeklyHours | null {
  const week = (data as { week?: unknown } | null)?.week;
  if (!week || typeof week !== "object") return null;
  const out: WeeklyHours = {};
  for (const day of DAYS) {
    const range = (week as Record<string, unknown>)[day];
    if (
      Array.isArray(range) &&
      range.length === 2 &&
      typeof range[0] === "string" &&
      typeof range[1] === "string" &&
      toMinutes(range[0]) !== null &&
      toMinutes(range[1]) !== null
    ) {
      out[day] = [range[0], range[1]];
    } else {
      out[day] = null;
    }
  }
  return out;
}

/** The day of the week and minutes since midnight, as the clock on the shop wall shows. */
function localClock(now: Date, timeZone: string): { day: Day; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  const day = DAYS[["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"))]!;
  return { day, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

function range(hours: WeeklyHours, day: Day): { open: number; close: number } | null {
  const r = hours[day];
  if (!r) return null;
  return { open: toMinutes(r[0])!, close: toMinutes(r[1])! };
}

const formatTime = (minutes: number) =>
  `${String(Math.floor(minutes / 60) % 24).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** Is the business open right now, and if not, when does it open next? */
export function getOpenStatus(hours: WeeklyHours, timeZone: string, now: Date): OpenStatus {
  const { day, minutes } = localClock(now, timeZone);
  const index = DAYS.indexOf(day);

  const today = range(hours, day);
  if (today) {
    const overnight = today.open > today.close;
    if (!overnight && minutes >= today.open && minutes < today.close) {
      return { open: true, closesAt: formatTime(today.close) };
    }
    if (overnight && minutes >= today.open) {
      return { open: true, closesAt: formatTime(today.close) };
    }
  }
  // Still inside last night's shift that ran past midnight?
  const yesterday = range(hours, DAYS[(index + 6) % 7]!);
  if (yesterday && yesterday.open > yesterday.close && minutes < yesterday.close) {
    return { open: true, closesAt: formatTime(yesterday.close) };
  }

  for (let ahead = 0; ahead <= 7; ahead++) {
    const d = DAYS[(index + ahead) % 7]!;
    const r = range(hours, d);
    if (!r) continue;
    if (ahead === 0 && r.open <= minutes) continue; // today's opening already passed
    return { open: false, next: { day: d, time: formatTime(r.open), daysAway: ahead } };
  }
  return { open: false, next: null };
}

/** "today at 12:00", "tomorrow at 12:00", "on Friday at 14:30". */
export function describeNextOpen(next: { day: Day; time: string; daysAway: number }): string {
  if (next.daysAway === 0) return `today at ${next.time}`;
  if (next.daysAway === 1) return `tomorrow at ${next.time}`;
  return `on ${DAY_NAMES[next.day]} at ${next.time}`;
}

export type AfterHoursMode = "info_only" | "take_orders";

/**
 * Why orders must not be taken right now, or null when they can be. By default a closed
 * business only answers questions (it cannot prepare an order), unless the owner chose
 * "take_orders" to accept orders for when they open.
 */
export function ordersBlockedNotice(status: OpenStatus, mode: AfterHoursMode): string | null {
  if (status.open || mode === "take_orders") return null;
  return status.next
    ? `The business is closed right now and opens ${describeNextOpen(status.next)}. Orders cannot be placed until then.`
    : "The business is closed right now. Orders cannot be placed.";
}

/** One line for the prompt's per-turn block. */
export function describeOpenStatus(status: OpenStatus, mode: AfterHoursMode): string {
  if (status.open) return `Business status: OPEN now, closes at ${status.closesAt}.`;
  const when = status.next ? ` Next opens ${describeNextOpen(status.next)}.` : "";
  const rule =
    mode === "take_orders"
      ? " Orders are accepted now for when the business opens; say clearly that preparation starts after opening."
      : " Do not start, change or confirm orders. Answer questions and tell the customer when you open.";
  return `Business status: CLOSED now.${when}${rule}`;
}
