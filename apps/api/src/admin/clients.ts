import { clients } from "@app/db";
import type { Db } from "@app/db";
import { eq, sql } from "drizzle-orm";

/**
 * Creating a business and setting its daily AI limit, from scripts run on the server. There is no
 * sign-up page: a business exists because someone who runs the platform made it (see the
 * create-client script). Its owner login is made next with create-staff.
 */

export type CreateClientResult =
  | { ok: true; clientId: string; slug: string }
  | {
      ok: false;
      reason: "bad_name" | "bad_slug" | "bad_timezone" | "bad_limit" | "slug_taken";
      message: string;
    };

const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

/** Is this a real timezone name, like "Asia/Karachi"? */
export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * The daily AI limit as US cents, from dollars typed by a person ("5", "2.50"). Null means no limit.
 * Anything that is not a clear amount is refused, so a typo cannot silently remove the safety net.
 */
export function parseDailyLimitUsd(
  text: string | undefined,
): { ok: true; cents: number | null } | { ok: false; message: string } {
  const value = (text ?? "").trim().toLowerCase();
  if (value === "" || value === "none") return { ok: true, cents: null };
  const m = /^(\d{1,5})(?:\.(\d{1,2}))?$/.exec(value);
  if (!m) return { ok: false, message: 'The limit must be dollars like 5 or 2.50, or "none".' };
  const cents = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || 0);
  if (cents <= 0)
    return { ok: false, message: "The limit must be more than zero. Use none for no limit." };
  return { ok: true, cents };
}

export async function createBusiness(
  db: Db,
  input: {
    name: string;
    slug: string;
    businessType: string;
    timezone?: string;
    defaultLanguage?: string;
    dailyLimitUsd?: string;
  },
): Promise<CreateClientResult> {
  const name = input.name.trim();
  if (!name || name.length > 80) {
    return {
      ok: false,
      reason: "bad_name",
      message: "The business needs a name of up to 80 characters.",
    };
  }
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG.test(slug)) {
    return {
      ok: false,
      reason: "bad_slug",
      message: "The slug is the short name used in scripts: 3 to 40 letters, digits and hyphens.",
    };
  }
  const timezone = input.timezone?.trim() || "Asia/Karachi";
  if (!isTimeZone(timezone)) {
    return { ok: false, reason: "bad_timezone", message: `"${timezone}" is not a timezone name.` };
  }
  const limit = parseDailyLimitUsd(input.dailyLimitUsd);
  if (!limit.ok) return { ok: false, reason: "bad_limit", message: limit.message };

  const [taken] = await db.select({ id: clients.id }).from(clients).where(eq(clients.slug, slug));
  if (taken)
    return {
      ok: false,
      reason: "slug_taken",
      message: `A business with the slug "${slug}" exists.`,
    };

  const [row] = await db
    .insert(clients)
    .values({
      name,
      slug,
      businessType: input.businessType.trim() || "business",
      timezone,
      defaultLanguage: input.defaultLanguage?.trim() || "ur",
      dailyCostCeilingMinor: limit.cents,
    })
    .returning({ id: clients.id });
  return { ok: true, clientId: row!.id, slug };
}

export type SetLimitResult =
  | { ok: true; cents: number | null }
  | { ok: false; reason: "no_such_business" | "bad_limit"; message: string };

/** Sets or removes a business's daily AI limit. */
export async function setDailyLimit(
  db: Db,
  input: { slug: string; dailyLimitUsd: string },
): Promise<SetLimitResult> {
  const limit = parseDailyLimitUsd(input.dailyLimitUsd);
  if (!limit.ok) return { ok: false, reason: "bad_limit", message: limit.message };
  const updated = await db
    .update(clients)
    .set({ dailyCostCeilingMinor: limit.cents, updatedAt: sql`now()` })
    .where(eq(clients.slug, input.slug.trim().toLowerCase()))
    .returning({ id: clients.id });
  if (updated.length === 0) {
    return {
      ok: false,
      reason: "no_such_business",
      message: `No business with the slug "${input.slug}".`,
    };
  }
  return { ok: true, cents: limit.cents };
}
