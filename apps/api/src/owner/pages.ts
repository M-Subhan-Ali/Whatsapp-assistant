import { can, type Action, type Role } from "@app/core";
import { html, raw } from "hono/html";

/**
 * The dashboard's pages. Everything is plain HTML built with Hono's `html` helper, which escapes
 * every inserted value, so a customer's name or message can never inject markup into a page.
 * (`raw` is used only for fixed, trusted text such as the stylesheet.)
 */

export const STYLES = raw(`
  :root { --ink:#1b1f23; --muted:#5b6670; --line:#e3e7eb; --bg:#f6f8fa; --card:#fff; --brand:#0b6b4d; --bad:#b42318; }
  * { box-sizing: border-box; }
  body { margin:0; font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; color:var(--ink); background:var(--bg); }
  header { background:var(--card); border-bottom:1px solid var(--line); padding:.75rem 1rem; display:flex; flex-wrap:wrap; gap:.5rem 1rem; align-items:center; justify-content:space-between; }
  header strong { color:var(--brand); }
  nav { display:flex; flex-wrap:wrap; gap:.25rem 1rem; }
  nav a { color:var(--ink); text-decoration:none; padding:.25rem 0; border-bottom:2px solid transparent; }
  nav a[aria-current="page"] { border-color:var(--brand); font-weight:600; }
  main { max-width:56rem; margin:0 auto; padding:1rem; }
  h1 { font-size:1.4rem; margin:.5rem 0 1rem; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:.75rem; padding:1rem; margin-bottom:1rem; }
  label { display:block; font-weight:600; margin:.75rem 0 .25rem; }
  input[type=email], input[type=password], input[type=text], input[type=number] { width:100%; padding:.65rem .75rem; font:inherit; border:1px solid #b9c2cb; border-radius:.5rem; }
  button { font:inherit; padding:.65rem 1rem; border:0; border-radius:.5rem; background:var(--brand); color:#fff; cursor:pointer; }
  button.link { background:none; color:var(--muted); padding:.25rem .5rem; text-decoration:underline; }
  .error { color:var(--bad); background:#fef3f2; border:1px solid #fecdca; padding:.6rem .75rem; border-radius:.5rem; margin:.75rem 0; }
  .muted { color:var(--muted); }
  .login { max-width:24rem; margin:3rem auto; }
  form.inline { display:inline; }
  h2 { font-size:1.05rem; margin:0 0 .5rem; }
  .small { font-size:.85rem; }
  .tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(9.5rem,1fr)); gap:.75rem; margin-bottom:1rem; }
  .tile { background:var(--card); border:1px solid var(--line); border-radius:.75rem; padding:.75rem 1rem; }
  .tile-value { font-size:1.6rem; font-weight:700; line-height:1.2; }
  .tile-label { font-weight:600; }
  ul.rows { list-style:none; margin:0; padding:0; }
  ul.rows li { display:flex; justify-content:space-between; gap:1rem; padding:.6rem 0; border-top:1px solid var(--line); }
  ul.rows li:first-child { border-top:0; }
  .amount { font-weight:700; white-space:nowrap; }
  .tabs { display:flex; flex-wrap:wrap; gap:.25rem 1rem; margin-bottom:1rem; }
  .tabs a { color:var(--ink); text-decoration:none; padding:.25rem 0; border-bottom:2px solid transparent; }
  .tabs a[aria-current="page"] { border-color:var(--brand); font-weight:600; }
  .notice { color:#05603a; background:#ecfdf3; border:1px solid #abefc6; padding:.6rem .75rem; border-radius:.5rem; margin:.75rem 0; }
  .order-head { display:flex; justify-content:space-between; gap:1rem; }
  ul.lines { margin:.5rem 0; padding-left:1.25rem; }
  .actions { display:flex; flex-wrap:wrap; gap:.5rem; align-items:flex-start; margin-top:.75rem; }
  details.danger summary { cursor:pointer; color:var(--bad); padding:.4rem 0; }
  button.bad { background:var(--bad); }
  button.secondary { background:#fff; color:var(--ink); border:1px solid #b9c2cb; }
  textarea { width:100%; padding:.65rem .75rem; font:inherit; border:1px solid #b9c2cb; border-radius:.5rem; resize:vertical; }
  a.strong { font-weight:700; color:var(--ink); text-decoration:none; }
  .preview { color:var(--muted); overflow-wrap:anywhere; }
  .nowrap { white-space:nowrap; }
  .flag { border-color:#fecdca; background:#fffbfa; }
  .thread { display:flex; flex-direction:column; gap:.5rem; }
  .day { text-align:center; color:var(--muted); font-size:.8rem; margin:.5rem 0 0; }
  .msg { max-width:85%; padding:.5rem .75rem; border-radius:.75rem; background:#f1f3f5; overflow-wrap:anywhere; }
  .msg.out { align-self:flex-end; background:#e6f4ee; }
  .msg.note { background:#fafafa; border:1px dashed var(--line); color:var(--muted); }
  .msg-meta { font-size:.8rem; }
  .text { white-space:pre-wrap; }
  .send-failed { color:var(--bad); font-size:.85rem; margin-top:.25rem; }
  .status-new { background:#fff4e5; color:#8a4b00; }
  .status-preparing { background:#e8f1fe; color:#0b4fa8; }
  .status-ready { background:#e7f7ee; color:#05603a; }
  .status-cancelled { background:#fef3f2; color:var(--bad); }
  .status-confirmed { background:#e7f7ee; color:#05603a; }
  .status-held { background:#fff4e5; color:#8a4b00; }
  .status-done { background:#eef0f2; color:var(--muted); }
  .status-expired { background:#f3f4f6; color:var(--muted); }
  .booking.dim { opacity:.6; }
  a.button-link { display:inline-block; padding:.65rem 1rem; border-radius:.5rem; background:#fff; color:var(--ink); border:1px solid #b9c2cb; text-decoration:none; }
  input[type=time] { padding:.45rem .5rem; font:inherit; border:1px solid #b9c2cb; border-radius:.5rem; }
  select { width:100%; padding:.65rem .75rem; font:inherit; border:1px solid #b9c2cb; border-radius:.5rem; background:#fff; }
  h3 { font-size:1rem; margin:1.25rem 0 .25rem; }
  .field { margin-bottom:.5rem; }
  .field-error { color:var(--bad); font-size:.85rem; margin-top:.25rem; }
  label.check { display:inline-flex; align-items:center; gap:.4rem; font-weight:400; margin:0; }
  .hours-row { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem; padding:.5rem 0; border-top:1px solid var(--line); }
  .hours-row:first-of-type { border-top:0; }
  .hours-day { width:6.5rem; }
  .row-actions { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem; justify-content:flex-end; }
  li.dim strong { color:var(--muted); }
  .badge { display:inline-block; font-size:.78rem; padding:.05rem .5rem; border-radius:999px; background:#eef4f1; color:var(--brand); margin:0 .25rem; }
`);

export type NavItem = { href: string; label: string; needs: Action };

/** The dashboard's sections. A section is added here as its screen is built. */
export const NAV: NavItem[] = [
  { href: "/owner", label: "Today", needs: "view_today" },
  { href: "/owner/orders", label: "Orders", needs: "view_orders" },
  { href: "/owner/bookings", label: "Bookings", needs: "view_bookings" },
  { href: "/owner/chats", label: "Chats", needs: "view_conversations" },
  { href: "/owner/handoffs", label: "Handoffs", needs: "resolve_handoff" },
  { href: "/owner/results", label: "Results", needs: "view_results" },
  { href: "/owner/menu", label: "Menu", needs: "toggle_availability" },
  { href: "/owner/settings", label: "Settings", needs: "edit_settings" },
];

type Page = {
  title: string;
  role: Role;
  email: string;
  current: string;
  body: unknown;
  live?: string;
};

export function layout(page: Page) {
  const links = NAV.filter((n) => can(page.role, n.needs));
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${page.title}</title>
        ${page.live ? html`<script src="/owner/live.js" defer></script>` : ""}
        <style>
          ${STYLES}
        </style>
      </head>
      <body>
        <header>
          <strong>Assistant</strong>
          <nav aria-label="Sections">
            ${links.map(
              (n) =>
                html`<a
                  href="${n.href}"
                  ${n.href === page.current ? raw('aria-current="page"') : ""}
                  >${n.label}</a
                >`,
            )}
          </nav>
          <span class="muted">
            <a href="/owner/account">${page.email}</a> (${page.role})
            <form class="inline" method="post" action="/owner/logout">
              <button class="link" type="submit">Log out</button>
            </form>
          </span>
        </header>
        ${
          page.live === undefined
            ? html`<main>${page.body}</main>`
            : html`<main data-live="${page.live}">${page.body}</main>`
        }
      </body>
    </html>`;
}

export function loginPage(opts: { error?: string; email?: string }) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>Log in</title>
        <style>
          ${STYLES}
        </style>
      </head>
      <body>
        <main class="login">
          <div class="card">
            <h1>Log in</h1>
            ${opts.error ? html`<p class="error" role="alert">${opts.error}</p>` : ""}
            <form method="post" action="/owner/login">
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
