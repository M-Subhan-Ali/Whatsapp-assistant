import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { getClientHealth, getMonthlyUsage, listAdminClients, withAdmin } from "@app/db";
import { securityHeaders, sameOriginOnly } from "../owner/middleware.ts";
import { adminLogin, adminLogout, type AdminAuthDeps } from "./auth.ts";
import { ADMIN_COOKIE, requireAdmin, type AdminEnv } from "./middleware.ts";
import { adminLayout, adminLoginPage } from "./pages.ts";
import { clientsBody, healthBody, usageBody } from "./screens.ts";

export type AdminDeps = AdminAuthDeps & {
  /** True in production so the login cookie travels over HTTPS only. */
  secureCookies: boolean;
};

const INVALID = "That email and password did not match.";
const LOCKED = "Too many wrong tries. Please wait a few minutes and try again.";
const MAX_EMAIL = 254;
const MAX_PASSWORD = 128;

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** "2026-12" shifted by some months. */
export function addMonths(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The month asked for in the address, or this month when it is missing or not a real month. */
export function parseMonth(value: string | undefined, now: Date): string {
  const thisMonth = now.toISOString().slice(0, 7);
  const m = value ? MONTH.exec(value) : null;
  if (!m) return thisMonth;
  const year = Number(m[1]);
  return year >= 2000 && year <= 2100 ? value! : thisMonth;
}

/**
 * The platform admin site, mounted at /admin. It is separate from the business dashboard: its own
 * login, its own session cookie, and reads only through the app_admin database role.
 */
export function createAdminRoutes(deps: AdminDeps) {
  const app = new Hono<AdminEnv>();
  const clockNow = () => (deps.now ?? (() => new Date()))();
  app.use("*", securityHeaders);
  app.use("*", sameOriginOnly);

  app.get("/login", async (c) => {
    return c.html(adminLoginPage({}));
  });

  app.post("/login", async (c) => {
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const email = typeof form.email === "string" ? form.email.trim() : "";
    const password = typeof form.password === "string" ? form.password : "";
    if (!email || !password || email.length > MAX_EMAIL || password.length > MAX_PASSWORD) {
      return c.html(adminLoginPage({ error: INVALID, email: email.slice(0, MAX_EMAIL) }), 401);
    }
    const result = await adminLogin(deps, { email, password });
    if (!result.ok) {
      return result.reason === "locked"
        ? c.html(adminLoginPage({ error: LOCKED, email }), 429)
        : c.html(adminLoginPage({ error: INVALID, email }), 401);
    }
    setCookie(c, ADMIN_COOKIE, result.token, {
      httpOnly: true,
      secure: deps.secureCookies,
      sameSite: "Lax",
      path: "/admin", // sent to the admin site only, never to the dashboard or the webhook
      expires: result.expiresAt,
    });
    return c.redirect("/admin", 303);
  });

  app.post("/logout", async (c) => {
    await adminLogout(deps, getCookie(c, ADMIN_COOKIE));
    deleteCookie(c, ADMIN_COOKIE, { path: "/admin", secure: deps.secureCookies });
    return c.redirect("/admin/login", 303);
  });

  app.get("/", requireAdmin(deps), async (c) => {
    const admin = c.get("admin");
    const clients = await withAdmin(deps.db, (tx) => listAdminClients(tx));
    return c.html(
      adminLayout({
        title: "Clients",
        email: admin.email,
        current: "clients",
        body: clientsBody(clients),
      }),
    );
  });

  app.get("/usage", requireAdmin(deps), async (c) => {
    const admin = c.get("admin");
    const now = clockNow();
    const month = parseMonth(c.req.query("month"), now);
    const rows = await withAdmin(deps.db, (tx) => getMonthlyUsage(tx, `${month}-01`));
    return c.html(
      adminLayout({
        title: "Usage and cost",
        email: admin.email,
        current: "usage",
        body: usageBody({
          month,
          previous: addMonths(month, -1),
          next: addMonths(month, 1),
          current: now.toISOString().slice(0, 7),
          rows,
        }),
      }),
    );
  });

  app.get("/health", requireAdmin(deps), async (c) => {
    const admin = c.get("admin");
    const rows = await withAdmin(deps.db, (tx) => getClientHealth(tx));
    return c.html(
      adminLayout({
        title: "Health",
        email: admin.email,
        current: "health",
        body: healthBody(rows, clockNow()),
      }),
    );
  });

  return app;
}
