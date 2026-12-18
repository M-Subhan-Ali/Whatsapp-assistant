import { tool } from "ai";
import { z } from "zod";
import {
  addDays,
  clockTime,
  findSlotAt,
  findSlots,
  firstDayWithSlots,
  formatMoney,
  isExplicitYes,
  localDate,
  parseWeeklyHours,
  zonedTime,
  type SlotQuery,
  type WeeklyHours,
} from "@app/core";
import {
  cancelBooking,
  confirmBooking,
  createBooking,
  findHeldBooking,
  listBookableServices,
  listBusyRanges,
  listCustomerBookings,
  listKnowledge,
  withTenant,
  type BookableService,
  type BookingDetails,
  type Db,
  type Tx,
} from "@app/db";
import type { PresentationHolder } from "./presentation.ts";

export type BookingToolsContext = {
  db: Db;
  clientId: string;
  conversationId: string;
  currency: string;
  timeZone: string;
  now: () => Date;
  /** Where tools record that the reply should carry Confirm buttons. */
  presentation?: PresentationHolder;
};

/** Something the model can fix by asking differently or choosing another time. */
class BookingToolError extends Error {}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;
/**
 * How many times to list for one day: a whole day of half hours, so evening times are never hidden.
 * And how many days ahead to look for the next day with a free time.
 */
const MAX_TIMES_SHOWN = 48;
const LOOK_AHEAD_DAYS = 14;

const TAKEN = "That time is not available. Call check_slots again and offer only times it returns.";

async function guarded<T extends object>(fn: () => Promise<T>) {
  try {
    return { ok: true as const, ...(await fn()) };
  } catch (error) {
    if (error instanceof BookingToolError) return { ok: false as const, error: error.message };
    throw error;
  }
}

/** "Monday 14 December", for the model to say back to the customer. */
function dayLabel(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

export function createBookingTools(ctx: BookingToolsContext) {
  const inTenant = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(ctx.db, ctx.clientId, fn);

  /** Reads what a booking depends on, or says plainly that bookings are not set up. */
  async function setup(tx: Tx): Promise<{ hours: WeeklyHours; services: BookableService[] }> {
    const [hoursItem] = await listKnowledge(tx, { kind: "hours" });
    const hours = hoursItem ? parseWeeklyHours(hoursItem.data) : null;
    if (!hours) {
      throw new BookingToolError(
        "Bookings are not set up: this business has not set its opening hours. Tell the customer the owner will arrange it, and hand the chat to the owner.",
      );
    }
    return { hours, services: await listBookableServices(tx) };
  }

  const findService = (services: BookableService[], serviceId: string) => {
    const service = services.find((s) => s.id === serviceId);
    if (!service) {
      throw new BookingToolError(
        "No such service. Call list_services and use a serviceId from its results.",
      );
    }
    return service;
  };

  /** Checks a date the customer asked for, in the business's own calendar. */
  const checkDate = (date: string) => {
    if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
      throw new BookingToolError("The date must be written YYYY-MM-DD, like 2026-12-14.");
    }
    if (date < localDate(ctx.now(), ctx.timeZone)) {
      throw new BookingToolError("That date has already passed. Ask for a date from today on.");
    }
  };

  /** What the slot rules need for this service: calendar entries around the days in question. */
  async function queryFor(
    tx: Tx,
    hours: WeeklyHours,
    service: BookableService,
    firstDate: string,
    days: number,
  ): Promise<Omit<SlotQuery, "date">> {
    const busy = await listBusyRanges(tx, {
      from: zonedTime(addDays(firstDate, -1), 0, ctx.timeZone),
      to: zonedTime(addDays(firstDate, days + 1), 0, ctx.timeZone),
    });
    return {
      hours,
      timeZone: ctx.timeZone,
      now: ctx.now(),
      durationMinutes: service.durationMinutes,
      bufferMinutes: service.bufferMinutes,
      busy,
    };
  }

  /** A booking as the model should repeat it to the customer. */
  const describe = (b: BookingDetails) => ({
    bookingId: b.id,
    service: b.serviceName ?? "Booking",
    date: localDate(b.startsAt, ctx.timeZone),
    day: dayLabel(localDate(b.startsAt, ctx.timeZone)),
    startsAt: clockTime(b.startsAt, ctx.timeZone),
    endsAt: clockTime(b.endsAt, ctx.timeZone),
  });

  /**
   * What the model is told after create_booking. A new booking is only a HOLD until the customer
   * says yes; the reply is sent with Confirm / Change time / Cancel buttons.
   */
  const holdReply = (
    service: BookableService,
    start: Date,
    end: Date,
    bookingId: string,
    status: "pending" | "confirmed" | "cancelled" | "done",
    alreadyBookedBefore: boolean,
  ) => {
    const confirmed = status === "confirmed";
    if (!confirmed) ctx.presentation?.set({ kind: "confirm", subject: "booking" });
    return {
      held: !confirmed,
      status: confirmed ? ("confirmed" as const) : ("held_waiting_for_customer_yes" as const),
      alreadyBookedBefore,
      ...describe({
        id: bookingId,
        status,
        startsAt: start,
        endsAt: end,
        serviceName: service.name,
        notes: null,
      }),
      price: service.priceMinor == null ? null : formatMoney(service.priceMinor, ctx.currency),
      instruction: confirmed
        ? "This booking is already confirmed. Tell the customer the service, the day and the time."
        : "The time is only HELD, not booked yet. In one short message give the customer the service, the day, the time and the price, and ask them to confirm; the reply is sent with Confirm buttons, so do not ask them to type yes. Call confirm_booking only after they answer with an explicit yes.",
    };
  };

  const shownTimes = (times: string[]) => ({
    times: times.slice(0, MAX_TIMES_SHOWN),
    moreTimesNotShown: Math.max(times.length - MAX_TIMES_SHOWN, 0),
  });

  return {
    list_services: tool({
      description:
        "List the services the customer can book, with length and price. Use it when they want to book something, to get the serviceId that check_slots and create_booking need.",
      inputSchema: z.object({}),
      execute: () =>
        guarded(async () => {
          const { services } = await inTenant(setup);
          return {
            services: services.map((s) => ({
              serviceId: s.id,
              name: s.name,
              lengthMinutes: s.durationMinutes,
              price: s.priceMinor == null ? null : formatMoney(s.priceMinor, ctx.currency),
              description: s.description,
              alsoCalled: s.aliases,
            })),
          };
        }),
    }),

    check_slots: tool({
      description:
        "Find the free start times for a service on one day. Work out the date from what the customer said and today's date, then offer a few of the times returned. If the day has none, nextDay shows the first later day that does. Never offer a time this tool did not return.",
      inputSchema: z.object({
        serviceId: z.string().uuid(),
        date: z
          .string()
          .regex(DATE)
          .describe("The day, written YYYY-MM-DD, in the business's local calendar"),
      }),
      execute: ({ serviceId, date }) =>
        guarded(async () =>
          inTenant(async (tx) => {
            const { hours, services } = await setup(tx);
            const service = findService(services, serviceId);
            checkDate(date);
            const base = await queryFor(tx, hours, service, date, LOOK_AHEAD_DAYS);
            const today = findSlots({ ...base, date }).map((s) => s.time);
            const next =
              today.length > 0
                ? null
                : firstDayWithSlots(base, addDays(date, 1), LOOK_AHEAD_DAYS - 1);
            return {
              service: service.name,
              lengthMinutes: service.durationMinutes,
              date,
              day: dayLabel(date),
              ...shownTimes(today),
              nextDay: next
                ? {
                    date: next.date,
                    day: dayLabel(next.date),
                    ...shownTimes(next.slots.map((s) => s.time)),
                  }
                : null,
            };
          }),
        ),
    }),

    create_booking: tool({
      description:
        "Hold a time for a service, at a time returned by check_slots. Only call it after the customer has chosen one specific time and clearly wants it. It re-checks that the time is still free. The booking is NOT final: it is held for 30 minutes until the customer confirms (see the result's instruction, then confirm_booking).",
      inputSchema: z.object({
        serviceId: z.string().uuid(),
        date: z.string().regex(DATE).describe("YYYY-MM-DD, as given to check_slots"),
        time: z
          .string()
          .regex(TIME)
          .describe("The start time exactly as check_slots returned it, HH:MM"),
        notes: z.string().max(300).optional().describe("Anything the customer asked for, one line"),
      }),
      execute: ({ serviceId, date, time, notes }) =>
        guarded(async () =>
          inTenant(async (tx) => {
            const { hours, services } = await setup(tx);
            const service = findService(services, serviceId);
            checkDate(date);
            if (!TIME.test(time)) throw new BookingToolError("The time must be written HH:MM.");

            // Asking again for a time this chat already holds returns that booking. (Its own
            // time is no longer "free", so this has to come before the free-time check.)
            const [h, m] = time.split(":").map(Number) as [number, number];
            const held = await findHeldBooking(tx, {
              conversationId: ctx.conversationId,
              serviceId: service.id,
              startsAt: zonedTime(date, h * 60 + m, ctx.timeZone),
            });
            if (held) {
              return holdReply(service, held.startsAt, held.endsAt, held.id, held.status, true);
            }

            const base = await queryFor(tx, hours, service, date, 1);
            // The same rules as check_slots decide: a time that is not on its list cannot be booked.
            const slot = findSlotAt({ ...base, date }, time);
            if (!slot) throw new BookingToolError(TAKEN);

            const result = await createBooking(tx, {
              clientId: ctx.clientId,
              conversationId: ctx.conversationId,
              serviceId: service.id,
              startsAt: slot.start,
              endsAt: slot.end,
              blockedUntil: new Date(slot.end.getTime() + service.bufferMinutes * 60_000),
              notes: notes ?? null,
            });
            if (!result.ok) {
              throw new BookingToolError(
                result.error === "slot_taken" ? TAKEN : "This chat could not be found.",
              );
            }
            return holdReply(
              service,
              slot.start,
              slot.end,
              result.bookingId,
              result.status,
              result.alreadyBooked,
            );
          }),
        ),
    }),

    confirm_booking: tool({
      description:
        "Confirm a held booking. Only call it after the customer's LATEST message is an explicit yes to the booking summary, typed or by tapping Confirm (a voice note does not count). It refuses otherwise and says why. Then tell the customer the booking is confirmed, with the service, the day and the time.",
      inputSchema: z.object({
        bookingId: z.string().uuid().describe("The bookingId from create_booking or my_bookings"),
      }),
      execute: ({ bookingId }) =>
        guarded(async () => {
          const result = await inTenant((tx) =>
            confirmBooking(tx, {
              conversationId: ctx.conversationId,
              bookingId,
              isYes: isExplicitYes,
            }),
          );
          if (!result.ok) throw new BookingToolError(result.error);
          return {
            confirmed: true,
            alreadyConfirmed: result.already,
            ...describe(result.booking),
            instruction:
              "Tell the customer the booking is confirmed: the service, the day and the time. Do not ask them to confirm again.",
          };
        }),
    }),

    my_bookings: tool({
      description:
        "List this customer's upcoming bookings (held and confirmed) with their bookingIds. Use it when they ask about their booking, or want to cancel or change one.",
      inputSchema: z.object({}),
      execute: () =>
        guarded(async () => {
          const mine = await inTenant((tx) =>
            listCustomerBookings(tx, { conversationId: ctx.conversationId, now: ctx.now() }),
          );
          return {
            bookings: mine.map((b) => ({
              ...describe(b),
              status: b.status === "confirmed" ? "confirmed" : "held_waiting_for_customer_yes",
            })),
          };
        }),
    }),

    cancel_booking: tool({
      description:
        "Cancel one of this customer's bookings, held or confirmed, that has not started. Use the bookingId from my_bookings. Only when the customer clearly asks to cancel or move it. Then tell them it is cancelled.",
      inputSchema: z.object({ bookingId: z.string().uuid() }),
      execute: ({ bookingId }) =>
        guarded(async () => {
          const result = await inTenant((tx) =>
            cancelBooking(tx, { conversationId: ctx.conversationId, bookingId, now: ctx.now() }),
          );
          if (!result.ok) throw new BookingToolError(result.error);
          return {
            cancelled: true,
            alreadyCancelled: result.already,
            ...describe(result.booking),
            instruction:
              "Tell the customer the booking is cancelled, with the service, the day and the time.",
          };
        }),
    }),
  };
}
