import { getClientProfile, getTodaySummary, withTenant } from "@app/db";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { login, logout, staffForToken, type AuthDeps } from "./auth.ts";
import {
  requireCan,
  requireStaff,
  sameOriginOnly,
  securityHeaders,
  SESSION_COOKIE,
  type OwnerEnv,
} from "./middleware.ts";
import { layout, loginPage } from "./pages.ts";
import { todayBody } from "./today.ts";

export type OwnerDeps = AuthDeps & {
  /** Send the login cookie only over HTTPS. True in production. */
  secureCookies: boolean;
};

// Same message for a wrong password and an unknown email: never say which one was wrong.
const INVALID = "That email or password is not right.";
const LOCKED = "Too many wrong tries. Please wait a few minutes and try again.";

const MAX_EMAIL = 254;
const MAX_PASSWORD = 128;

/** The owner dashboard, mounted at /owner. */
export function createOwnerRoutes(deps: OwnerDeps) {
  const app = new Hono<OwnerEnv>();
  app.use("*", securityHeaders);
  app.use("*", sameOriginOnly);

  app.get("/login", async (c) => {
    // Someone already logged in has no reason to see the login form.
    if (await staffForToken(deps, getCookie(c, SESSION_COOKIE))) return c.redirect("/owner", 302);
    return c.html(loginPage({}));
  });

  app.post("/login", async (c) => {
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const email = typeof form.email === "string" ? form.email.trim() : "";
    const password = typeof form.password === "string" ? form.password : "";
    if (!email || !password || email.length > MAX_EMAIL || password.length > MAX_PASSWORD) {
      return c.html(loginPage({ error: INVALID, email: email.slice(0, MAX_EMAIL) }), 401);
    }

    const result = await login(deps, { email, password });
    if (!result.ok) {
      return result.reason === "locked"
        ? c.html(loginPage({ error: LOCKED, email }), 429)
        : c.html(loginPage({ error: INVALID, email }), 401);
    }

    setCookie(c, SESSION_COOKIE, result.token, {
      httpOnly: true, // not readable by page scripts
      secure: deps.secureCookies,
      sameSite: "Lax",
      path: "/owner", // sent to the dashboard only, never to the webhook
      expires: result.expiresAt,
    });
    return c.redirect("/owner", 303);
  });

  app.post("/logout", async (c) => {
    await logout(deps, getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/owner", secure: deps.secureCookies });
    return c.redirect("/owner/login", 303);
  });

  app.get("/", requireStaff(deps), requireCan("view_today"), async (c) => {
    const staff = c.get("staff");
    const now = (deps.now ?? (() => new Date()))();
    // Everything below runs as this person's business only (row-level security).
    const { client, summary } = await withTenant(deps.db, staff.clientId, async (tx) => {
      const client = await getClientProfile(tx, staff.clientId);
      const summary = await getTodaySummary(tx, { timeZone: client.timezone, now });
      return { client, summary };
    });
    return c.html(
      layout({
        title: "Today",
        role: staff.role,
        email: staff.email,
        current: "/owner",
        body: todayBody(summary, { now, timeZone: client.timezone, currency: client.currency }),
      }),
    );
  });

  return app;
}
