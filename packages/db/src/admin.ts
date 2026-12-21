import { and, eq, gt, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { adminSessions, adminUsers } from "./schema.ts";
import type { Tx } from "./tenant.ts";

/**
 * The platform admin: the people who run the service itself, not any one business.
 *
 * Two separate halves, kept apart on purpose:
 *  - ACCOUNTS (this file's first half) are stored in admin_users / admin_sessions and, like staff
 *    logins, are read on the plain database before anyone is identified. No business session can
 *    reach these tables.
 *  - READING usage and health (second half) happens inside withAdmin, which switches to the
 *    app_admin database role. That role has no access to any table at all, only to three
 *    aggregate views. So even a bug in an admin screen cannot show a message, a customer or an
 *    order: the database refuses.
 */

// ---------------------------------------------------------------- accounts

export type AdminRecord = {
  id: string;
  email: string;
  passwordHash: string | null;
  failedLogins: number;
  lockedUntil: Date | null;
};

const adminColumns = {
  id: adminUsers.id,
  email: adminUsers.email,
  passwordHash: adminUsers.passwordHash,
  failedLogins: adminUsers.failedLogins,
  lockedUntil: adminUsers.lockedUntil,
};

/** Finds an admin by email, ignoring case. */
export async function findAdminByEmail(db: Db, email: string): Promise<AdminRecord | null> {
  const [row] = await db
    .select(adminColumns)
    .from(adminUsers)
    .where(sql`lower(${adminUsers.email}) = lower(${email.trim()})`)
    .limit(1);
  return row ?? null;
}

/** Creates an admin. The password is hashed by the caller. Fails if the email is taken. */
export async function createAdminUser(
  db: Db,
  input: { email: string; passwordHash: string },
): Promise<{ id: string }> {
  const [row] = await db
    .insert(adminUsers)
    .values({ email: input.email.trim(), passwordHash: input.passwordHash })
    .returning({ id: adminUsers.id });
  return row!;
}

/** Counts a wrong password and, at the limit, locks the account for a while, in one statement. */
export async function recordFailedAdminLogin(
  db: Db,
  adminId: string,
  opts: { maxFailures: number; lockMs: number; now: Date },
): Promise<{ locked: boolean }> {
  const until = new Date(opts.now.getTime() + opts.lockMs);
  const [row] = await db
    .update(adminUsers)
    .set({
      failedLogins: sql`${adminUsers.failedLogins} + 1`,
      lockedUntil: sql`case when ${adminUsers.failedLogins} + 1 >= ${opts.maxFailures} then ${until.toISOString()}::timestamptz else ${adminUsers.lockedUntil} end`,
    })
    .where(eq(adminUsers.id, adminId))
    .returning({ lockedUntil: adminUsers.lockedUntil });
  return { locked: !!row?.lockedUntil && row.lockedUntil > opts.now };
}

export async function clearFailedAdminLogins(db: Db, adminId: string): Promise<void> {
  await db
    .update(adminUsers)
    .set({ failedLogins: 0, lockedUntil: null })
    .where(eq(adminUsers.id, adminId));
}

export async function createAdminSession(
  db: Db,
  input: { adminUserId: string; tokenHash: string; expiresAt: Date },
): Promise<void> {
  await db.insert(adminSessions).values(input);
}

/** The admin behind a session cookie, or null if the session is unknown or has run out. */
export async function findAdminSession(
  db: Db,
  tokenHash: string,
  now: Date,
): Promise<{ adminId: string; email: string } | null> {
  const [row] = await db
    .select({ adminId: adminUsers.id, email: adminUsers.email })
    .from(adminSessions)
    .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.adminUserId))
    .where(and(eq(adminSessions.tokenHash, tokenHash), gt(adminSessions.expiresAt, now)))
    .limit(1);
  return row ?? null;
}

export async function deleteAdminSession(db: Db, tokenHash: string): Promise<void> {
  await db.delete(adminSessions).where(eq(adminSessions.tokenHash, tokenHash));
}

// ---------------------------------------------------------------- reading usage and health

/**
 * Runs fn as the platform admin. Inside it the session acts as the app_admin role, which can read
 * only the admin_clients, monthly_usage and client_health views: nothing else, not even `clients`.
 */
export function withAdmin<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local role app_admin`);
    return fn(tx);
  });
}

const num = (v: unknown) => (v == null ? 0 : Number(v));
const at = (v: unknown) => (v == null ? null : new Date(v as string));

export type AdminClient = {
  id: string;
  name: string;
  slug: string;
  businessType: string;
  timezone: string;
  currency: string;
  status: "active" | "paused";
  dailyCostCeilingMinor: number | null;
  createdAt: Date;
  phoneNumbers: number;
  /** True when every WhatsApp number of the business has its own access token stored. */
  allNumbersHaveToken: boolean;
  staffLogins: number;
};

/** Every business, with the facts an admin needs to know it exists and is set up. */
export async function listAdminClients(tx: Tx): Promise<AdminClient[]> {
  const rows = await tx.execute<Record<string, unknown>>(
    sql`select * from admin_clients order by lower(name), id`,
  );
  return rows.map((r) => ({
    id: r.id as string,
    name: r.name as string,
    slug: r.slug as string,
    businessType: r.business_type as string,
    timezone: r.timezone as string,
    currency: r.currency as string,
    status: r.status as "active" | "paused",
    dailyCostCeilingMinor:
      r.daily_cost_ceiling_minor == null ? null : num(r.daily_cost_ceiling_minor),
    createdAt: new Date(r.created_at as string),
    phoneNumbers: num(r.phone_numbers),
    allNumbersHaveToken: r.all_numbers_have_token === true,
    staffLogins: num(r.staff_logins),
  }));
}

export type MonthlyUsageRow = {
  clientId: string;
  name: string;
  slug: string;
  llmInputTokens: number;
  llmOutputTokens: number;
  speechSeconds: number;
  callMinutes: number;
  waBillableMessages: number;
  /** Billable WhatsApp messages recorded without a price (no rate set for their category). */
  waMessagesUnpriced: number;
  /** Language model, speech and calls, in millionths of a USD. */
  aiCostMicros: number;
  /** WhatsApp message fees that have a known price, in millionths of a USD. */
  waCostMicros: number;
};

/**
 * What every business used in one calendar month (UTC), including businesses that used nothing.
 * `month` is the first day of the month, "YYYY-MM-01".
 */
export async function getMonthlyUsage(tx: Tx, month: string): Promise<MonthlyUsageRow[]> {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    select c.id as client_id, c.name, c.slug,
           u.llm_input_tokens, u.llm_output_tokens, u.speech_seconds, u.call_minutes,
           u.wa_billable_messages, u.wa_messages_unpriced, u.ai_cost_micros, u.wa_cost_micros
    from admin_clients c
    left join monthly_usage u on u.client_id = c.id and u.month = ${month}::date
    order by lower(c.name), c.id
  `);
  return rows.map((r) => ({
    clientId: r.client_id as string,
    name: r.name as string,
    slug: r.slug as string,
    llmInputTokens: num(r.llm_input_tokens),
    llmOutputTokens: num(r.llm_output_tokens),
    speechSeconds: num(r.speech_seconds),
    callMinutes: num(r.call_minutes),
    waBillableMessages: num(r.wa_billable_messages),
    waMessagesUnpriced: num(r.wa_messages_unpriced),
    aiCostMicros: num(r.ai_cost_micros),
    waCostMicros: num(r.wa_cost_micros),
  }));
}

export type ClientHealthRow = {
  clientId: string;
  name: string;
  slug: string;
  status: "active" | "paused";
  lastUsageAt: Date | null;
  lastInboundAt: Date | null;
  openAlerts: number;
  failedOwnerAlerts24h: number;
  failedMessages24h: number;
  inbound24h: number;
  outbound24h: number;
  aiSpend24hMicros: number;
  /** AI and speech spend since midnight on the business's own clock. */
  aiSpendTodayMicros: number;
  /** The daily AI limit in millionths of a dollar, or null when the business has none. */
  dailyCeilingMicros: number | null;
};

/** Is each business working? Counts and times only. */
export async function getClientHealth(tx: Tx): Promise<ClientHealthRow[]> {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    select c.id as client_id, c.name, c.slug, c.status, h.*
    from admin_clients c
    join client_health h on h.client_id = c.id
    order by lower(c.name), c.id
  `);
  return rows.map((r) => ({
    clientId: r.client_id as string,
    name: r.name as string,
    slug: r.slug as string,
    status: r.status as "active" | "paused",
    lastUsageAt: at(r.last_usage_at),
    lastInboundAt: at(r.last_inbound_at),
    openAlerts: num(r.open_alerts),
    failedOwnerAlerts24h: num(r.failed_owner_alerts_24h),
    failedMessages24h: num(r.failed_messages_24h),
    inbound24h: num(r.inbound_24h),
    outbound24h: num(r.outbound_24h),
    aiSpend24hMicros: num(r.ai_spend_24h_micros),
    aiSpendTodayMicros: num(r.ai_spend_today_micros),
    dailyCeilingMicros: r.daily_ceiling_micros == null ? null : num(r.daily_ceiling_micros),
  }));
}

export type ClientSetupRow = {
  clientId: string;
  name: string;
  slug: string;
  status: "active" | "paused";
  phoneNumbers: number;
  numbersWithToken: number;
  hasOwnerLogin: boolean;
  menuItems: number;
  bookableServices: number;
  hasOpeningHours: boolean;
  faqsAndPolicies: number;
  hasAlertPhone: boolean;
  hasCostLimit: boolean;
  hasCustomerMessage: boolean;
  hasOrder: boolean;
  /** Numbers whose connection started but has not finished (a step failed, or it is still going). */
  numbersUnfinished: number;
};

/** What is set up for each business, as counts and yes/no answers. Never what was entered. */
export async function getClientSetup(tx: Tx): Promise<ClientSetupRow[]> {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    select c.id as client_id, c.name, c.slug, c.status, s.*
    from admin_clients c
    join client_setup s on s.client_id = c.id
    order by lower(c.name), c.id
  `);
  return rows.map((r) => ({
    clientId: r.client_id as string,
    name: r.name as string,
    slug: r.slug as string,
    status: r.status as "active" | "paused",
    phoneNumbers: num(r.phone_numbers),
    numbersWithToken: num(r.numbers_with_token),
    hasOwnerLogin: r.has_owner_login === true,
    menuItems: num(r.menu_items),
    bookableServices: num(r.bookable_services),
    hasOpeningHours: r.has_opening_hours === true,
    faqsAndPolicies: num(r.faqs_and_policies),
    hasAlertPhone: r.has_alert_phone === true,
    hasCostLimit: r.has_cost_limit === true,
    hasCustomerMessage: r.has_customer_message === true,
    hasOrder: r.has_order === true,
    numbersUnfinished: num(r.numbers_unfinished),
  }));
}
