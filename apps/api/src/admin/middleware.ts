import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { adminForToken, type Admin, type AdminAuthDeps } from "./auth.ts";

/** The admin session cookie. Its name and path differ from the business dashboard's. */
export const ADMIN_COOKIE = "admin_session";

export type AdminEnv = { Variables: { admin: Admin } };

/** Requires a logged-in platform admin. Sends everyone else to the admin login page. */
export const requireAdmin = (deps: AdminAuthDeps): MiddlewareHandler<AdminEnv> => {
  return async (c, next) => {
    const admin = await adminForToken(deps, getCookie(c, ADMIN_COOKIE));
    if (!admin) return c.redirect("/admin/login", 302);
    c.set("admin", admin);
    return next();
  };
};
