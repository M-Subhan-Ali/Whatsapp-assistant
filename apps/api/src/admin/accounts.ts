import { hashPassword, validatePassword } from "@app/core";
import { createAdminUser, findAdminByEmail } from "@app/db";
import type { Db } from "@app/db";

export type CreateAdminResult =
  | { ok: true; adminId: string }
  | { ok: false; reason: "weak_password" | "email_taken" | "bad_email"; message: string };

/**
 * Creates a platform admin login. There is no sign-up page and no way to become an admin from the
 * website: only someone with access to the server can run the create-admin script.
 */
export async function createAdminAccount(
  db: Db,
  input: { email: string; password: string },
): Promise<CreateAdminResult> {
  const email = input.email.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return { ok: false, reason: "bad_email", message: "That does not look like an email address." };
  }
  const problem = validatePassword(input.password);
  if (problem) return { ok: false, reason: "weak_password", message: problem };
  if (await findAdminByEmail(db, email)) {
    return { ok: false, reason: "email_taken", message: "An admin already uses that email." };
  }
  const { id } = await createAdminUser(db, {
    email,
    passwordHash: await hashPassword(input.password),
  });
  return { ok: true, adminId: id };
}
