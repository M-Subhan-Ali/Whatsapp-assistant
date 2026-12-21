import type { PhoneConnection } from "@app/db";
import { html } from "hono/html";

/**
 * Settings, WhatsApp: connecting the business's own number through Meta's Embedded Signup, and
 * seeing whether each number is working. Only an owner can open it.
 */

/** Messages shown after an action. Only these fixed texts can appear, never anything from the URL. */
export const WHATSAPP_NOTICES = {
  retried: { kind: "ok", text: "Connected. The number is ready to use." },
  retry_failed: {
    kind: "error",
    text: "Meta stopped the connection again. See the reason below, and try again in a minute.",
  },
  retry_unavailable: {
    kind: "error",
    text: "That connection cannot be retried. Please connect the number again.",
  },
  not_set_up: {
    kind: "error",
    text: "Connecting a number is not set up on this service yet.",
  },
} as const;

export type WhatsappNoticeCode = keyof typeof WHATSAPP_NOTICES;
export const isWhatsappNotice = (v: unknown): v is WhatsappNoticeCode =>
  typeof v === "string" && Object.hasOwn(WHATSAPP_NOTICES, v);

/** The Meta app details the browser button needs. None of them is a secret. */
export type SignupConfig = { appId: string; configId: string; apiVersion: string };

/**
 * The page allows scripts and frames from Facebook only when the button is shown, and nowhere
 * else on the dashboard. (Everything else keeps the strict default policy.)
 */
export const SIGNUP_PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self' https://connect.facebook.net",
  "style-src 'unsafe-inline'",
  "img-src 'self' data: https://*.facebook.com https://*.fbcdn.net",
  "form-action 'self'",
  "frame-src https://www.facebook.com https://web.facebook.com",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "connect-src 'self' https://*.facebook.com https://graph.facebook.com",
].join("; ");

const STATUS_LABEL: Record<PhoneConnection["status"], { label: string; css: string }> = {
  connected: { label: "Connected", css: "status-confirmed" },
  pending: { label: "In progress", css: "status-held" },
  failed: { label: "Stopped", css: "status-cancelled" },
};

export type WhatsappPage = {
  connections: PhoneConnection[];
  /** Present when the Meta app is set up: shows the connect button. */
  signup?: SignupConfig;
  notice?: WhatsappNoticeCode;
  /** Is the service able to connect numbers at all (Meta client and encryption key present)? */
  canConnect: boolean;
};

export function whatsappBody(p: WhatsappPage) {
  const notice = p.notice ? WHATSAPP_NOTICES[p.notice] : undefined;
  return html`<h1>WhatsApp</h1>
    ${
      notice
        ? html`<p class="${notice.kind === "ok" ? "notice" : "error"}" role="status">
            ${notice.text}
          </p>`
        : ""
    }
    <section class="card">
      <h2>Your numbers</h2>
      ${
        p.connections.length === 0
          ? html`<p class="muted">No WhatsApp number is connected yet.</p>`
          : html`<ul class="rows">
              ${p.connections.map((c) => {
                const s = STATUS_LABEL[c.status];
                return html`<li>
                  <div>
                    <strong>${c.displayNumber}</strong>
                    <span class="badge ${s.css}">${s.label}</span>
                    ${c.detail ? html`<div class="muted small">${c.detail}</div>` : ""}
                  </div>
                  <div class="row-actions">
                    ${
                      c.status !== "connected" && c.hasToken
                        ? html`<form
                            class="inline"
                            method="post"
                            action="/owner/settings/whatsapp/${c.id}/retry"
                          >
                            <button type="submit" class="secondary">Try again</button>
                          </form>`
                        : ""
                    }
                  </div>
                </li>`;
              })}
            </ul>`
      }
    </section>
    <section class="card">
      <h2>Connect a number</h2>
      ${
        p.signup && p.canConnect
          ? html`<p class="muted">
                Sign in with Meta, choose your business's WhatsApp number, and follow the steps in
                Meta's window. When it finishes this page connects the number for you and sends a
                test message to your alert number, if you have set one in Settings.
              </p>
              <p>
                <button
                  id="connect-whatsapp"
                  type="button"
                  data-app-id="${p.signup.appId}"
                  data-config-id="${p.signup.configId}"
                  data-api-version="${p.signup.apiVersion}"
                >
                  Connect with Meta
                </button>
              </p>
              <p id="connect-status" class="muted" role="status"></p>
              <script src="/owner/embedded-signup.js" defer></script>`
          : html`<p class="muted">
              Connecting a number from here is not switched on yet. Until then, ask the platform
              team to connect your number.
            </p>`
      }
    </section>`;
}

/**
 * The script behind the "Connect with Meta" button. It opens Meta's Embedded Signup window, waits
 * for the one-time code and for Meta to say which number was chosen, and sends both to our own
 * server. It runs only on the WhatsApp settings page, and holds no secret: the app id and config
 * id come from the page, and the exchange of the code for a token happens on the server.
 */
export const EMBEDDED_SIGNUP_SCRIPT = `(() => {
  const button = document.getElementById("connect-whatsapp");
  if (!button) return;
  const status = document.getElementById("connect-status");
  const say = (text) => { status.textContent = text; };
  const done = (text) => { button.disabled = false; say(text); };
  let session = null; // which number and account Meta says were connected

  window.addEventListener("message", (event) => {
    if (event.origin !== "https://www.facebook.com" && event.origin !== "https://web.facebook.com") return;
    try {
      const data = JSON.parse(event.data);
      if (data.type === "WA_EMBEDDED_SIGNUP" && data.event === "FINISH" && data.data) {
        session = { phoneNumberId: String(data.data.phone_number_id), wabaId: String(data.data.waba_id) };
      }
    } catch (e) { /* not a message about signup */ }
  });

  window.fbAsyncInit = () => {
    FB.init({ appId: button.dataset.appId, autoLogAppEvents: true, xfbml: false, version: button.dataset.apiVersion });
  };
  const sdk = document.createElement("script");
  sdk.async = true;
  sdk.defer = true;
  sdk.crossOrigin = "anonymous";
  sdk.src = "https://connect.facebook.net/en_US/sdk.js";
  document.head.appendChild(sdk);

  const send = (code, triesLeft) => {
    // Meta's message about the number can arrive just before or just after the sign-in callback.
    if (!session && triesLeft > 0) return setTimeout(() => send(code, triesLeft - 1), 300);
    if (!session) return done("Meta did not say which number was connected. Please try again.");
    fetch("/owner/settings/whatsapp/connect", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: code, wabaId: session.wabaId, phoneNumberId: session.phoneNumberId }),
    })
      .then((res) => res.json())
      .then((result) => {
        say(result.message || "Done.");
        if (result.ok) location.reload();
        else button.disabled = false;
      })
      .catch(() => done("Could not reach the server. Please try again."));
  };

  button.addEventListener("click", () => {
    if (!window.FB) return say("Meta's sign-in is still loading. Please try again in a moment.");
    button.disabled = true;
    say("Waiting for you to finish in Meta's window...");
    window.FB.login(
      (response) => {
        const code = response && response.authResponse && response.authResponse.code;
        if (!code) return done("The connection was cancelled.");
        say("Connecting your number...");
        send(code, 10);
      },
      {
        config_id: button.dataset.configId,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {}, featureType: "", sessionInfoVersion: "3" },
      },
    );
  });
})();
`;
