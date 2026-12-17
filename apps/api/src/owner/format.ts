/** Small helpers for showing times, people and reasons in plain words on the dashboard. */

/** "just now", "5 min ago", "2 h ago", "3 days ago". Future times read as "just now". */
export function ago(date: Date, now: Date): string {
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/** The customer's name if they gave one, otherwise their number. */
export function customerLabel(name: string | null, waId: string): string {
  const trimmed = name?.trim();
  return trimmed ? trimmed : `+${waId}`;
}

/** The time of day in the business's own timezone, e.g. "16:00". */
export function clock(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

const HANDOFF_REASONS: Record<string, string> = {
  complaint: "Complaint",
  refund: "Refund request",
  requested_person: "Asked for a person",
  failed_attempts: "Assistant could not understand",
  tool_error: "Something went wrong",
  other: "Needs a person",
};

export const handoffReasonLabel = (reason: string): string => HANDOFF_REASONS[reason] ?? reason;

/** Cuts long text so one customer message cannot take over the screen. */
export function shorten(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** A length of time in plain words: "5 min", "2 h", "3 days". Under a minute reads "under a minute". */
export function duration(ms: number): string {
  const minutes = Math.floor(Math.max(ms, 0) / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day" : `${days} days`;
}
