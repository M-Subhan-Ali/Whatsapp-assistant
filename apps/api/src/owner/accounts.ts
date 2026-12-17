import { hashPassword, validatePassword } from "@app/core";
import { clients, createStaffUser, findStaffByEmail } from "@app/db";
import type { Db } from "@app/db";
import { eq } from "drizzle-orm";

export type CreateAccountResult =
  | { ok: true; staffId: string }
  | {
      ok: false;
      reason: "no_such_business" | "weak_password" | "email_taken" | "bad_email";
      message: string;
    };

/**
 * Creates a dashboard login for a business. There is deliberately no public sign-up page: an
 * owner login is created by whoever runs the platform (see the create-staff script), and the
 * owner can add their own staff later from Settings.
 */
export async function createStaffAccount(
  db: Db,
  input: { businessSlug: string; email: string; role: "owner" | "staff"; password: string },
): Promise<CreateAccountResult> {
  const email = input.email.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return { ok: false, reason: "bad_email", message: "That does not look like an email address." };
  }
  const problem = validatePassword(input.password);
  if (problem) return { ok: false, reason: "weak_password", message: problem };

  const [business] = await db
    .select({ id: clients.id })
    .from(clients)
    .where(eq(clients.slug, input.businessSlug));
  if (!business) {
    return {
      ok: false,
      reason: "no_such_business",
      message: `No business with the slug "${input.businessSlug}".`,
    };
  }
  if (await findStaffByEmail(db, email)) {
    return { ok: false, reason: "email_taken", message: "Someone already uses that email." };
  }

  const { id } = await createStaffUser(db, {
    clientId: business.id,
    email,
    role: input.role,
    passwordHash: await hashPassword(input.password),
  });
  return { ok: true, staffId: id };
}
