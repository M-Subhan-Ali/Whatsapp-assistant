import { addDays, clockTime, localDate } from "@app/core";
import type { CalendarBooking } from "@app/db";
import { html } from "hono/html";
import { customerLabel, shorten } from "./format.ts";

/** Messages shown after an action. Only these fixed texts can appear, never anything from the URL. */
export const BOOKING_NOTICES = {
  cancelled: {
    kind: "ok",
    text: "Booking cancelled and the time is free again. The customer has not been told automatically: message them from Chats if they need to know.",
  },
  done: { kind: "ok", text: "Marked as done." },
  already_cancelled: { kind: "error", text: "That booking was already cancelled." },
  finished: { kind: "error", text: "That booking is already finished." },
  not_confirmed: { kind: "error", text: "Only a confirmed booking can be marked as done." },
  not_started: { kind: "error", text: "That booking has not started yet." },
  not_found: { kind: "error", text: "That booking could not be found." },
} as const;

export type BookingNoticeCode = keyof typeof BOOKING_NOTICES;
export const isBookingNotice = (v: unknown): v is BookingNoticeCode =>
  typeof v === "string" && Object.hasOwn(BOOKING_NOTICES, v);

type Look = { label: string; css: string };

/** How a booking's state reads to the owner. */
export function statusLook(b: Pick<CalendarBooking, "status" | "holdExpired">): Look {
  if (b.status === "confirmed") return { label: "Confirmed", css: "status-confirmed" };
  if (b.status === "done") return { label: "Done", css: "status-done" };
  if (b.status === "cancelled") return { label: "Cancelled", css: "status-cancelled" };
  return b.holdExpired
    ? { label: "Hold expired", css: "status-expired" }
    : { label: "Held, waiting for the customer's yes", css: "status-held" };
}

/** Does this booking still occupy its time? A cancelled, finished or expired one does not. */
export const isLive = (b: Pick<CalendarBooking, "status" | "holdExpired">) =>
  b.status === "confirmed" || (b.status === "pending" && !b.holdExpired);

/** "Monday 14 December", from a YYYY-MM-DD date. */
function dayHeading(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

/** "14 to 20 December 2026" (or across months: "28 December 2026 to 3 January 2027"). */
export function weekRangeLabel(weekStart: string): string {
  const end = addDays(weekStart, 6);
  const part = (date: string, withMonth: boolean, withYear: boolean) => {
    const [y, m, d] = date.split("-").map(Number) as [number, number, number];
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      day: "numeric",
      ...(withMonth ? { month: "long" } : {}),
      ...(withYear ? { year: "numeric" } : {}),
    }).format(new Date(Date.UTC(y, m - 1, d)));
  };
  const sameMonth = weekStart.slice(0, 7) === end.slice(0, 7);
  return sameMonth
    ? `${part(weekStart, false, false)} to ${part(end, true, true)}`
    : `${part(weekStart, true, weekStart.slice(0, 4) !== end.slice(0, 4))} to ${part(end, true, true)}`;
}

function actions(b: CalendarBooking, week: string, now: Date) {
  const canCancel = isLive(b);
  const canFinish = b.status === "confirmed" && b.startsAt <= now;
  if (!canCancel && !canFinish) return "";
  return html`<div class="actions">
    ${
      canFinish
        ? html`<form class="inline" method="post" action="/owner/bookings/${b.id}/done">
            <input type="hidden" name="week" value="${week}" />
            <button type="submit">Mark done</button>
          </form>`
        : ""
    }
    ${
      canCancel
        ? html`<details class="danger">
            <summary>Cancel booking…</summary>
            <p class="muted small">
              The time becomes free for other customers. The customer is not told automatically.
            </p>
            <form class="inline" method="post" action="/owner/bookings/${b.id}/cancel">
              <input type="hidden" name="week" value="${week}" />
              <button type="submit" class="bad">Yes, cancel this booking</button>
            </form>
          </details>`
        : ""
    }
  </div>`;
}

function card(
  b: CalendarBooking,
  p: { week: string; now: Date; timeZone: string; canManage: boolean },
) {
  const look = statusLook(b);
  return html`<article class="card booking ${isLive(b) ? "" : "dim"}">
    <div class="order-head">
      <div>
        <strong>${clockTime(b.startsAt, p.timeZone)} to ${clockTime(b.endsAt, p.timeZone)}</strong>
        · ${b.serviceName ?? "Booking"}
        <span class="badge ${look.css}">${look.label}</span>
        <div class="muted small">
          ${customerLabel(b.customerName, b.customerWaId)}
          ${b.conversationId ? html`· <a href="/owner/chats/${b.conversationId}">Open chat</a>` : ""}
        </div>
      </div>
    </div>
    ${b.notes ? html`<p class="muted">Note: ${shorten(b.notes, 200)}</p>` : ""}
    ${p.canManage ? actions(b, p.week, p.now) : ""}
  </article>`;
}

export type BookingsPage = {
  /** The Monday of the week shown, YYYY-MM-DD. */
  weekStart: string;
  /** The Monday of the week that contains today. */
  thisWeek: string;
  bookings: CalendarBooking[];
  timeZone: string;
  now: Date;
  canManage: boolean;
  notice?: BookingNoticeCode;
};

/** The Bookings screen: one week at a time, each day with its appointments in order. */
export function bookingsBody(p: BookingsPage) {
  const today = localDate(p.now, p.timeZone);
  const days = Array.from({ length: 7 }, (_, i) => addDays(p.weekStart, i)).map((date) => ({
    date,
    bookings: p.bookings.filter((b) => localDate(b.startsAt, p.timeZone) === date),
  }));
  const live = p.bookings.filter(isLive).length;
  const notice = p.notice ? BOOKING_NOTICES[p.notice] : undefined;
  const link = (week: string) => `/owner/bookings?week=${week}`;

  return html`<h1>Bookings</h1>
    ${
      notice
        ? html`<p class="${notice.kind === "ok" ? "notice" : "error"}" role="status">
            ${notice.text}
          </p>`
        : ""
    }
    <nav class="tabs" aria-label="Week">
      <a href="${link(addDays(p.weekStart, -7))}">← Earlier</a>
      <a href="${link(p.thisWeek)}" ${p.weekStart === p.thisWeek ? html`aria-current="page"` : ""}
        >This week</a
      >
      <a href="${link(addDays(p.weekStart, 7))}">Later →</a>
    </nav>
    <p class="muted">
      ${weekRangeLabel(p.weekStart)} ·
      ${live === 0 ? "no bookings" : `${live} booking${live === 1 ? "" : "s"}`}
    </p>
    ${days.map(
      (day) =>
        html`<section>
          <h2>
            ${dayHeading(day.date)}
            ${day.date === today ? html`<span class="badge">Today</span>` : ""}
          </h2>
          ${
            day.bookings.length === 0
              ? html`<p class="muted small">Nothing booked.</p>`
              : day.bookings.map((b) =>
                  card(b, {
                    week: p.weekStart,
                    now: p.now,
                    timeZone: p.timeZone,
                    canManage: p.canManage,
                  }),
                )
          }
        </section>`,
    )}`;
}
