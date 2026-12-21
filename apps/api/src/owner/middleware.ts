import { can, type Action } from "@app/core";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { staffForToken, type AuthDeps, type Staff } from "./auth.ts";

export const SESSION_COOKIE = "session";

export type OwnerEnv = { Variables: { staff: Staff } };

const DEFAULT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; connect-src 'self'";

/** A policy a single page asked for, keyed by its request. Everything else gets the default. */
const pagePolicies = new WeakMap<Request, string>();

/**
 * Lets ONE page use a different content security policy than the strict default. Only the page
 * that calls this is affected, for that response alone. Use it sparingly: the default allows
 * nothing from outside this site.
 */
export function setPageCsp(c: Context, policy: string): void {
  pagePolicies.set(c.req.raw, policy);
}

/**
 * Headers for every dashboard page. Pages show private business data, so they must not be
 * cached, framed by another site, or allowed to load anything from elsewhere.
 */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Frame-Options", "DENY");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "same-origin");
  c.header("Content-Security-Policy", pagePolicies.get(c.req.raw) ?? DEFAULT_CSP);
};

/**
 * Stops other websites from making a logged-in owner's browser submit forms here. Anything that
 * changes data must come from a page on this same site: the browser's Origin (or, failing that,
 * Referer) header has to match our own host. A request with neither is refused.
 */
export const sameOriginOnly: MiddlewareHandler = async (c, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return next();
  const host = c.req.header("host");
  const fromHost = hostOf(c.req.header("origin") ?? c.req.header("referer"));
  if (!host || !fromHost || fromHost !== host) return c.text("Forbidden", 403);
  return next();
};

/** The host part of an Origin or Referer header, or null if it is missing or not a URL. */
function hostOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

/** Requires a logged-in person. Sends everyone else to the login page. */
export const requireStaff = (deps: AuthDeps): MiddlewareHandler<OwnerEnv> => {
  return async (c, next) => {
    const staff = await staffForToken(deps, getCookie(c, SESSION_COOKIE));
    if (!staff) return c.redirect("/owner/login", 302);
    c.set("staff", staff);
    return next();
  };
};

/** Requires that the logged-in person's role allows an action. Use after requireStaff. */
export const requireCan =
  (action: Action): MiddlewareHandler<OwnerEnv> =>
  async (c, next) => {
    if (!can(c.get("staff").role, action)) return c.text("You do not have access to this.", 403);
    return next();
  };

export const currentStaff = (c: Context<OwnerEnv>): Staff => c.get("staff");
