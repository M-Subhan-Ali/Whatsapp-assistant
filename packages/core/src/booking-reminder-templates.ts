import type { AlertLanguage, AlertTemplate } from "./owner-alert-templates.ts";

/**
 * The reminder a customer gets shortly before their confirmed booking.
 *
 * The customer may not have written to the business for days, so outside 24 hours of their last
 * message WhatsApp only allows an approved template; inside it, the same text goes as an
 * ordinary message. One definition serves both. These are the exact name, languages and bodies
 * to submit to Meta (category "Utility"); changing a body means submitting a new version.
 *
 * {{1}} the business, {{2}} the service, {{3}} the day and time, like "Monday 14 December, 10:00".
 */
export const BOOKING_REMINDER_TEMPLATES: Record<AlertLanguage, AlertTemplate> = {
  en: {
    name: "booking_reminder",
    language: "en",
    body: "Reminder from {{1}}: your {{2}} is booked for {{3}}. Reply here if you need to change or cancel.",
  },
  ur: {
    name: "booking_reminder",
    language: "ur",
    body: "یاد دہانی از {{1}}: آپ کی {{2}} {{3}} کے لیے بک ہے۔ تبدیل یا منسوخ کرنے کے لیے یہاں جواب دیں۔",
  },
};

/** The reminder goes out once the booking is this close... */
export const REMINDER_LEAD_MINUTES = 180;
/** ...but only if the booking was made at least this long before it, so a booking made an hour
 *  ago is not "reminded" about. */
export const REMINDER_MIN_BOOKED_AHEAD_MINUTES = 240;

/** "Monday 14 December, 10:00" on the business's own clock. */
export function reminderWhen(start: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(start);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get("weekday")} ${get("day")} ${get("month")}, ${get("hour")}:${get("minute")}`;
}
