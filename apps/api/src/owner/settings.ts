import { knownTimeZones, LANGUAGES, type AlertPrefs, type Errors, type RawForm } from "@app/core";
import type { StaffMember, SupportActivity } from "@app/db";
import { html } from "hono/html";
import { ago, clock } from "./format.ts";

/** Messages shown after an action. Only these fixed texts can appear, never anything from the URL. */
export const SETTINGS_NOTICES = {
  business_saved: { kind: "ok", text: "Business details saved." },
  alerts_saved: { kind: "ok", text: "Alert preferences saved." },
  staff_added: { kind: "ok", text: "Login added. Share the password with them privately." },
  role_changed: { kind: "ok", text: "Role changed." },
  staff_removed: { kind: "ok", text: "Login removed. They are logged out." },
  password_reset: { kind: "ok", text: "New password set. They are logged out everywhere." },
  not_found: { kind: "error", text: "That person could not be found." },
  is_self: {
    kind: "error",
    text: "You cannot do that to your own login. Ask another owner.",
  },
  last_owner: { kind: "error", text: "A business needs at least one owner." },
  weak_password: { kind: "error", text: "That password is too weak. Use at least 10 characters." },
} as const;

export type SettingsNoticeCode = keyof typeof SETTINGS_NOTICES;
export const isSettingsNotice = (v: unknown): v is SettingsNoticeCode =>
  typeof v === "string" && Object.hasOwn(SETTINGS_NOTICES, v);

export const ACCOUNT_NOTICES = {
  changed: { kind: "ok", text: "Password changed. Your other devices were logged out." },
  wrong_current: { kind: "error", text: "Your current password is not right." },
  weak: { kind: "error", text: "The new password is too weak. Use at least 10 characters." },
  mismatch: { kind: "error", text: "The two new passwords are not the same." },
} as const;

export type AccountNoticeCode = keyof typeof ACCOUNT_NOTICES;
export const isAccountNotice = (v: unknown): v is AccountNoticeCode =>
  typeof v === "string" && Object.hasOwn(ACCOUNT_NOTICES, v);

const banner = (n: { kind: string; text: string } | undefined) =>
  n ? html`<p class="${n.kind === "ok" ? "notice" : "error"}" role="status">${n.text}</p>` : "";

const err = (e: string | undefined) =>
  e ? html`<div class="field-error" role="alert">${e}</div>` : "";

// ---------------------------------------------------------------- the Settings page

/** What the owner typed into a form that failed, handed back so nothing is lost. */
export type SettingsRedo =
  | { section: "business"; values: RawForm; errors: Errors }
  | { section: "alerts"; values: RawForm; errors: Errors }
  | { section: "staff"; values: RawForm; errors: Errors };

export type SettingsPage = {
  business: { name: string; timezone: string; defaultLanguage: string; currency: string };
  alerts: AlertPrefs;
  staff: StaffMember[];
  /** What has happened with platform support's access to this business's chats, newest first. */
  supportLog: SupportActivity[];
  myStaffId: string;
  now: Date;
  notice?: SettingsNoticeCode;
  redo?: SettingsRedo;
};

function businessSection(p: SettingsPage) {
  const v = p.redo?.section === "business" ? p.redo.values : undefined;
  const e = p.redo?.section === "business" ? p.redo.errors : {};
  const name = v?.name ?? p.business.name;
  const timezone = v?.timezone ?? p.business.timezone;
  const language = v?.defaultLanguage ?? p.business.defaultLanguage;
  return html`<section class="card" id="business">
    <h2>Business</h2>
    <form method="post" action="/owner/settings/business">
      <div class="field">
        <label for="name">Business name</label>
        <input id="name" name="name" type="text" value="${name}" maxlength="80" />
        ${err(e.name)}
      </div>
      <div class="field">
        <label for="timezone">Timezone</label>
        <input id="timezone" name="timezone" type="text" value="${timezone}" list="zones" />
        <datalist id="zones">
          ${knownTimeZones().map((z) => html`<option value="${z}"></option>`)}
        </datalist>
        <div class="muted small">
          Used for opening hours and for "today" on the dashboard. For example Asia/Karachi.
        </div>
        ${err(e.timezone)}
      </div>
      <div class="field">
        <label for="defaultLanguage">Language the assistant uses by default</label>
        <select id="defaultLanguage" name="defaultLanguage">
          ${LANGUAGES.map(
            (l) =>
              html`<option value="${l.code}" ${l.code === language ? html`selected` : ""}>
                ${l.label}
              </option>`,
          )}
        </select>
        <div class="muted small">
          The assistant still answers in the language each customer writes in.
        </div>
        ${err(e.defaultLanguage)}
      </div>
      <p class="muted small">
        Currency: ${p.business.currency} (set up by us, ask if it needs to change).
      </p>
      <p><button type="submit">Save business details</button></p>
    </form>
  </section>`;
}

function alertsSection(p: SettingsPage) {
  const v = p.redo?.section === "alerts" ? p.redo.values : undefined;
  const e = p.redo?.section === "alerts" ? p.redo.errors : {};
  const on = (key: "newOrders" | "handoffs" | "dailySummary") =>
    v ? v[key] === "on" || v[key] === "true" : p.alerts[key];
  const phone = v?.phone ?? p.alerts.phone ?? "";
  const box = (name: string, label: string, checked: boolean) =>
    html`<div class="field">
      <label class="check"
        ><input type="checkbox" name="${name}" ${checked ? html`checked` : ""} /> ${label}</label
      >
    </div>`;
  return html`<section class="card" id="alerts">
    <h2>Alerts</h2>
    <p class="muted small">
      Choose what we tell you about, and the WhatsApp number to tell. Alerts are switched on when
      WhatsApp is connected.
    </p>
    <form method="post" action="/owner/settings/alerts">
      ${box("newOrders", "A customer places a new order", on("newOrders"))}
      ${box("handoffs", "A chat needs a person", on("handoffs"))}
      ${box("dailySummary", "Send me a summary at the end of each day (about 9 pm, your local time)", on("dailySummary"))}
      <div class="field">
        <label for="phone">Send alerts to this WhatsApp number</label>
        <input
          id="phone"
          name="phone"
          type="text"
          value="${phone}"
          maxlength="25"
          inputmode="tel"
        />
        <div class="muted small">For example +923001234567 or 03001234567.</div>
        ${err(e.phone)}
      </div>
      <p><button type="submit">Save alert preferences</button></p>
    </form>
  </section>`;
}

function staffRow(m: StaffMember, p: SettingsPage) {
  const isMe = m.id === p.myStaffId;
  const locked = m.lockedUntil && m.lockedUntil > p.now;
  const otherRole = m.role === "owner" ? "staff" : "owner";
  return html`<li>
    <div>
      <strong>${m.email}</strong>
      ${isMe ? html`<span class="badge">You</span>` : ""}
      <span class="badge">${m.role === "owner" ? "Owner" : "Staff"}</span>
      ${locked ? html`<span class="badge status-cancelled">Locked after wrong passwords</span>` : ""}
      <div class="muted small">Added ${ago(m.createdAt, p.now)}</div>
    </div>
    ${
      isMe
        ? html`<div class="muted small">Change your own password from your account page.</div>`
        : html`<div class="row-actions">
            <form class="inline" method="post" action="/owner/settings/staff/${m.id}/role">
              <input type="hidden" name="role" value="${otherRole}" />
              <button type="submit" class="secondary">
                ${m.role === "owner" ? "Make staff" : "Make owner"}
              </button>
            </form>
            <details class="danger">
              <summary>Reset password</summary>
              <form method="post" action="/owner/settings/staff/${m.id}/password">
                <label for="pw-${m.id}">New password</label>
                <input
                  id="pw-${m.id}"
                  name="password"
                  type="password"
                  autocomplete="new-password"
                  minlength="10"
                  maxlength="128"
                  required
                />
                <p><button type="submit">Set password</button></p>
              </form>
            </details>
            <details class="danger">
              <summary>Remove</summary>
              <p class="small">${m.email} will be logged out and can no longer sign in.</p>
              <form method="post" action="/owner/settings/staff/${m.id}/remove">
                <button type="submit" class="bad">Remove this login</button>
              </form>
            </details>
          </div>`
    }
  </li>`;
}

function staffSection(p: SettingsPage) {
  const v = p.redo?.section === "staff" ? p.redo.values : undefined;
  const e = p.redo?.section === "staff" ? p.redo.errors : {};
  return html`<section class="card" id="staff">
    <h2>People who can log in</h2>
    <ul class="rows">
      ${p.staff.map((m) => staffRow(m, p))}
    </ul>
    <h3>Add a login</h3>
    <form method="post" action="/owner/settings/staff">
      <div class="field">
        <label for="new-email">Email</label>
        <input id="new-email" name="email" type="text" value="${v?.email ?? ""}" maxlength="254" />
        ${err(e.email)}
      </div>
      <div class="field">
        <label for="new-role">Role</label>
        <select id="new-role" name="role">
          <option value="staff" ${v?.role !== "owner" ? html`selected` : ""}>
            Staff: orders, chats, handoffs and marking items sold out
          </option>
          <option value="owner" ${v?.role === "owner" ? html`selected` : ""}>
            Owner: everything, including menu, settings and people
          </option>
        </select>
        ${err(e.role)}
      </div>
      <div class="field">
        <label for="new-password">Password</label>
        <input
          id="new-password"
          name="password"
          type="password"
          autocomplete="new-password"
          maxlength="128"
        />
        <div class="muted small">
          At least 10 characters. Tell them the password in person or by phone, not in a group chat.
        </div>
        ${err(e.password)}
      </div>
      <p><button type="submit">Add login</button></p>
    </form>
  </section>`;
}

function whatsappLink() {
  return html`<section class="card" id="whatsapp">
    <h2>WhatsApp number</h2>
    <p class="muted">Connect your business's WhatsApp number, and see whether it is working.</p>
    <p><a class="button-link" href="/owner/settings/whatsapp">Manage your WhatsApp number</a></p>
  </section>`;
}

/** What an entry of the support log says, in plain words. */
export function describeSupportEntry(e: SupportActivity): string {
  const messages = typeof e.detail.messages === "number" ? e.detail.messages : null;
  switch (e.action) {
    case "support_grant_created":
      return "You let support see one chat";
    case "support_grant_revoked":
      return "You ended support's access to a chat";
    case "support_chat_viewed":
      return `Support looked at a chat${messages === null ? "" : ` (${messages} message${messages === 1 ? "" : "s"})`}`;
    case "support_view_denied": {
      const why =
        e.detail.why === "revoked"
          ? "you had ended access"
          : e.detail.why === "expired"
            ? "access had run out"
            : "there was no access";
      return `Support tried to open a chat but was refused (${why})`;
    }
    default:
      return e.action;
  }
}

function supportSection(p: SettingsPage) {
  const day = (d: Date) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: p.business.timezone,
      day: "numeric",
      month: "short",
    }).format(d);
  return html`<section class="card" id="support">
    <h2>Support access</h2>
    <p class="muted">
      Nobody on the platform team can read your chats, customers or orders. If you want help with a
      chat, open it and choose "Let support see this chat": that opens one chat, for a limited time,
      and you can end it whenever you like. Everything support does is listed here and cannot be
      changed or removed.
    </p>
    ${
      p.supportLog.length === 0
        ? html`<p class="muted">Support has never had access to a chat of yours.</p>`
        : html`<ul class="rows">
            ${p.supportLog.map(
              (e) =>
                html`<li>
                  <div>
                    ${describeSupportEntry(e)}
                    ${
                      e.subjectId ? html`· <a href="/owner/chats/${e.subjectId}">Open chat</a>` : ""
                    }
                    <div class="muted small">
                      ${e.actorType === "admin" ? "Support" : "You"} (${e.actorLabel})
                    </div>
                  </div>
                  <div class="muted small nowrap">
                    ${day(e.at)}, ${clock(e.at, p.business.timezone)}
                  </div>
                </li>`,
            )}
          </ul>`
    }
  </section>`;
}

export function settingsBody(p: SettingsPage) {
  return html`<h1>Settings</h1>
    ${banner(p.notice ? SETTINGS_NOTICES[p.notice] : undefined)} ${businessSection(p)}
    ${alertsSection(p)} ${staffSection(p)} ${whatsappLink()} ${supportSection(p)}`;
}

// ---------------------------------------------------------------- the account page

export function accountBody(p: { email: string; role: string; notice?: AccountNoticeCode }) {
  return html`<h1>Your account</h1>
    ${banner(p.notice ? ACCOUNT_NOTICES[p.notice] : undefined)}
    <section class="card">
      <p>${p.email} <span class="badge">${p.role === "owner" ? "Owner" : "Staff"}</span></p>
      <h2>Change your password</h2>
      <form method="post" action="/owner/account/password">
        <div class="field">
          <label for="current">Current password</label>
          <input
            id="current"
            name="current"
            type="password"
            autocomplete="current-password"
            maxlength="128"
            required
          />
        </div>
        <div class="field">
          <label for="next">New password</label>
          <input
            id="next"
            name="next"
            type="password"
            autocomplete="new-password"
            minlength="10"
            maxlength="128"
            required
          />
        </div>
        <div class="field">
          <label for="again">New password again</label>
          <input
            id="again"
            name="again"
            type="password"
            autocomplete="new-password"
            minlength="10"
            maxlength="128"
            required
          />
        </div>
        <p><button type="submit">Change password</button></p>
      </form>
    </section>`;
}
