import {
  getOpenStatus,
  ordersBlockedNotice,
  parseWeeklyHours,
  type AfterHoursMode,
  type OpenStatus,
} from "@app/core";
import { listKnowledge, withTenant, type Db } from "@app/db";

export type BusinessHoursContext = {
  /** Null when the client has not set opening hours: treated as always open. */
  openStatus: OpenStatus | null;
  afterHoursMode: AfterHoursMode;
  /** Why orders are refused right now, or null when they are allowed. */
  closedMessage: string | null;
};

/** Reads the client's after-hours choice from `clients.settings`. Defaults to answering only. */
export function readAfterHoursMode(settings: unknown): AfterHoursMode {
  const mode = (settings as { afterHours?: unknown } | null)?.afterHours;
  return mode === "take_orders" ? "take_orders" : "info_only";
}

/** Works out, for this moment, whether the business is open and whether orders are allowed. */
export async function loadBusinessHours(
  db: Db,
  client: { id: string; timezone: string; settings: unknown },
  now: Date,
): Promise<BusinessHoursContext> {
  const afterHoursMode = readAfterHoursMode(client.settings);
  const [hoursItem] = await withTenant(db, client.id, (tx) => listKnowledge(tx, { kind: "hours" }));
  const week = hoursItem ? parseWeeklyHours(hoursItem.data) : null;
  if (!week) return { openStatus: null, afterHoursMode, closedMessage: null };

  const openStatus = getOpenStatus(week, client.timezone, now);
  return {
    openStatus,
    afterHoursMode,
    closedMessage: ordersBlockedNotice(openStatus, afterHoursMode),
  };
}
