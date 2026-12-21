import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  getClientHealth,
  getClientSetup,
  getMonthlyUsage,
  listAdminAuditLog,
  listAdminClients,
  listAdminSupportGrants,
  readChatForSupport,
  recordAudit,
  withAdmin,
} from "@app/db";
import { securityHeaders, sameOriginOnly } from "../owner/middleware.ts";
import { adminLogin, adminLogout, type AdminAuthDeps } from "./auth.ts";
import { ADMIN_COOKIE, requireAdmin, type AdminEnv } from "./middleware.ts";
import { onboardingBody } from "./onboarding.ts";
import { adminLayout, adminLoginPage } from "./pages.ts";
import { clientsBody, healthBody, usageBody } from "./screens.ts";
import { supportBody, supportChatBody } from "./support.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    // Logging in to the admin site is on the record too.
    await recordAudit(deps.db, {
      actorType: "admin",
      actorId: result.admin.adminId,
      actorLabel: result.admin.email,
      clientId: null,
      action: "admin_login",
    });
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

  // What businesses have allowed support to see, and the audit trail. No chat content here.
  const renderSupport = async (c: Context<AdminEnv>, notice?: string, status: 200 | 403 = 200) => {
    const admin = c.get("admin");
    const { grants, trail } = await withAdmin(deps.db, async (tx) => ({
      grants: await listAdminSupportGrants(tx),
      trail: await listAdminAuditLog(tx),
    }));
    return c.html(
      adminLayout({
        title: "Support access",
        email: admin.email,
        current: "support",
        body: supportBody({ grants, trail, notice }),
      }),
      status,
    );
  };

  app.get("/support", requireAdmin(deps), (c) => renderSupport(c));

  // Opening a chat is a button press (POST), not a link: a browser that pre-loads links must never
  // be able to read a chat. The database function records every opening, and every refusal.
  app.post("/support/:id/open", requireAdmin(deps), async (c) => {
    const admin = c.get("admin");
    const id = c.req.param("id");
    if (!UUID.test(id)) return renderSupport(c, "That access could not be found.", 403);
    const chat = await withAdmin(deps.db, (tx) =>
      readChatForSupport(tx, { grantId: id, adminId: admin.adminId, adminLabel: admin.email }),
    );
    if (!chat) {
      return renderSupport(
        c,
        "That access has ended, or was never given. The attempt has been recorded.",
        403,
      );
    }
    return c.html(
      adminLayout({
        title: "Support: a chat",
        email: admin.email,
        current: "support",
        body: supportChatBody(chat),
      }),
    );
  });

  app.get("/onboarding", requireAdmin(deps), async (c) => {
    const admin = c.get("admin");
    const rows = await withAdmin(deps.db, (tx) => getClientSetup(tx));
    return c.html(
      adminLayout({
        title: "Onboarding",
        email: admin.email,
        current: "onboarding",
        body: onboardingBody(rows),
      }),
    );
  });

  return app;
}
