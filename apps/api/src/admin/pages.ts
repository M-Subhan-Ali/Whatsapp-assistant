import { html, raw } from "hono/html";
import { STYLES } from "../owner/pages.ts";

/**
 * The platform admin's pages. Like the business dashboard they are plain server-rendered HTML
 * built with Hono's `html`, which escapes every value. They carry no script at all.
 */

const ADMIN_STYLES = raw(`
  main { max-width:80rem; }
  .scroll { overflow-x:auto; }
  table.data { width:100%; border-collapse:collapse; font-size:.9rem; }
  table.data th, table.data td { padding:.5rem .6rem; border-top:1px solid var(--line); text-align:left; vertical-align:top; }
  table.data thead th { border-top:0; color:var(--muted); font-weight:600; }
  table.data .num { text-align:right; white-space:nowrap; font-variant-numeric:tabular-nums; }
  table.data tfoot td { font-weight:700; border-top:2px solid var(--line); }
  .attn { color:var(--bad); font-weight:600; }
  .good { color:#05603a; }
  .status-active { background:#e7f7ee; color:#05603a; }
  .status-paused { background:#f3f4f6; color:var(--muted); }
`);

export type AdminNavKey = "clients" | "usage" | "health" | "onboarding" | "support";

const NAV: { key: AdminNavKey; href: string; label: string }[] = [
  { key: "clients", href: "/admin", label: "Clients" },
  { key: "usage", href: "/admin/usage", label: "Usage and cost" },
  { key: "health", href: "/admin/health", label: "Health" },
  { key: "onboarding", href: "/admin/onboarding", label: "Onboarding" },
  { key: "support", href: "/admin/support", label: "Support access" },
];

export function adminLayout(page: {
  title: string;
  email: string;
  current: AdminNavKey;
  body: unknown;
}) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${page.title}</title>
        <style>
          ${STYLES}
          ${ADMIN_STYLES}
        </style>
      </head>
      <body>
        <header>
          <strong>Platform admin</strong>
          <nav aria-label="Sections">
            ${NAV.map(
              (n) =>
                html`<a href="${n.href}" ${n.key === page.current ? raw('aria-current="page"') : ""}
                  >${n.label}</a
                >`,
            )}
          </nav>
          <span class="muted">
            ${page.email}
            <form class="inline" method="post" action="/admin/logout">
              <button class="link" type="submit">Log out</button>
            </form>
          </span>
        </header>
        <main>${page.body}</main>
      </body>
    </html>`;
}

export function adminLoginPage(opts: { error?: string; email?: string }) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>Admin log in</title>
        <style>
          ${STYLES}
        </style>
      </head>
      <body>
        <main class="login">
          <div class="card">
            <h1>Admin log in</h1>
            ${opts.error ? html`<p class="error" role="alert">${opts.error}</p>` : ""}
            <form method="post" action="/admin/login">
              <label for="email">Email</label>
              <input
                id="email"
                name="email"
                type="email"
                autocomplete="username"
                maxlength="254"
                required
                value="${opts.email ?? ""}"
              />
              <label for="password">Password</label>
              <input
                id="password"
                name="password"
                type="password"
                autocomplete="current-password"
                maxlength="128"
                required
              />
              <p><button type="submit">Log in</button></p>
            </form>
          </div>
        </main>
      </body>
    </html>`;
}
