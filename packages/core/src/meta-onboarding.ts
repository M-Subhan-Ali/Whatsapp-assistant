import { randomInt } from "node:crypto";

/**
 * Connecting a business's own WhatsApp number through Meta's "Embedded Signup". After the owner
 * finishes Meta's pop-up, the page hands us a one-time code and the ids of their WhatsApp business
 * account and number. We then do four things with Meta, which this interface names:
 *
 *   1. exchangeCode      swap the one-time code for an access token for that business
 *   2. getNumberDetails  read the number's display form, to show it back
 *   3. subscribeApp      have Meta send that business's messages to our webhook
 *   4. registerNumber    register the number for the Cloud API, with a 6-digit PIN
 *
 * Everything else uses the interface, so the real client can be switched on once there is a Meta
 * app, and tests run on the fake.
 */

export type OnboardingStep =
  "exchange_code" | "number_details" | "subscribe_app" | "register_number";

/** A step with Meta failed. The message is safe to show: it never contains a token or secret. */
export class MetaOnboardingError extends Error {
  readonly step: OnboardingStep;
  readonly status: number;
  /** True for rate limits and Meta outages, where trying again later can succeed. */
  readonly retryable: boolean;
  constructor(step: OnboardingStep, status: number, message?: string) {
    super(message ?? `Meta refused the "${step}" step (${status})`);
    this.name = "MetaOnboardingError";
    this.step = step;
    this.status = status;
    this.retryable = status === 429 || status >= 500 || status === 0;
  }
}

export interface MetaOnboardingClient {
  exchangeCode(code: string): Promise<{ accessToken: string }>;
  getNumberDetails(input: {
    phoneNumberId: string;
    accessToken: string;
  }): Promise<{ displayNumber: string; verifiedName: string | null }>;
  subscribeApp(input: { wabaId: string; accessToken: string }): Promise<void>;
  registerNumber(input: { phoneNumberId: string; pin: string; accessToken: string }): Promise<void>;
}

/** A random 6-digit PIN, as Meta requires for registering a number. */
export const generateRegistrationPin = (): string =>
  String(randomInt(0, 1_000_000)).padStart(6, "0");

// ---------------------------------------------------------------- the stand-in

export type FakeOnboardingOptions = {
  displayNumber?: string;
  /** Make one step fail, like Meta would. */
  failAt?: { step: OnboardingStep; status: number };
};

/** Development and test stand-in: records what it was asked and can be told to fail a step. */
export class FakeMetaOnboardingClient implements MetaOnboardingClient {
  readonly calls: { step: OnboardingStep; input: Record<string, string> }[] = [];
  private readonly options: FakeOnboardingOptions;
  constructor(options: FakeOnboardingOptions = {}) {
    this.options = options;
  }

  private run(step: OnboardingStep, input: Record<string, string>) {
    this.calls.push({ step, input });
    if (this.options.failAt?.step === step) {
      throw new MetaOnboardingError(step, this.options.failAt.status);
    }
  }

  async exchangeCode(code: string) {
    this.run("exchange_code", { code });
    return { accessToken: `fake-token-for-${code}` };
  }
  async getNumberDetails(input: { phoneNumberId: string; accessToken: string }) {
    this.run("number_details", { phoneNumberId: input.phoneNumberId });
    return {
      displayNumber: this.options.displayNumber ?? "+92 300 1234567",
      verifiedName: "Fake Business",
    };
  }
  async subscribeApp(input: { wabaId: string; accessToken: string }) {
    this.run("subscribe_app", { wabaId: input.wabaId });
  }
  async registerNumber(input: { phoneNumberId: string; pin: string; accessToken: string }) {
    this.run("register_number", { phoneNumberId: input.phoneNumberId, pin: input.pin });
  }
}

// ---------------------------------------------------------------- the real thing

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** Each call to Meta must finish within this long, or it counts as an outage. */
const TIMEOUT_MS = 15_000;

/** Real client for Meta's Graph API. */
export class CloudApiMetaOnboardingClient implements MetaOnboardingClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly apiVersion: string;
  private readonly fetchFn: FetchFn;

  constructor(opts: { appId: string; appSecret: string; apiVersion?: string; fetchFn?: FetchFn }) {
    this.appId = opts.appId;
    this.appSecret = opts.appSecret;
    this.apiVersion = opts.apiVersion ?? "v21.0";
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private url(path: string, query?: Record<string, string>): string {
    const q = query ? `?${new URLSearchParams(query).toString()}` : "";
    return `https://graph.facebook.com/${this.apiVersion}/${path}${q}`;
  }

  /** Calls Meta and returns the JSON. Errors name the step and the status, never the request. */
  private async call(
    step: OnboardingStep,
    url: string,
    init: { method: "GET" | "POST"; token?: string; body?: unknown },
  ): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: init.method,
        headers: {
          ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
          ...(init.body ? { "content-type": "application/json" } : {}),
        },
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // A network error or timeout: status 0 means "never got an answer", worth retrying.
      throw new MetaOnboardingError(step, 0, `Could not reach Meta for the "${step}" step`);
    }
    if (!res.ok) throw new MetaOnboardingError(step, res.status);
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  }

  async exchangeCode(code: string) {
    const body = await this.call(
      "exchange_code",
      this.url("oauth/access_token", {
        client_id: this.appId,
        client_secret: this.appSecret,
        code,
      }),
      { method: "GET" },
    );
    const accessToken = body.access_token;
    if (typeof accessToken !== "string" || !accessToken) {
      throw new MetaOnboardingError("exchange_code", 502, "Meta did not return an access token");
    }
    return { accessToken };
  }

  async getNumberDetails(input: { phoneNumberId: string; accessToken: string }) {
    const body = await this.call(
      "number_details",
      this.url(encodeURIComponent(input.phoneNumberId), {
        fields: "display_phone_number,verified_name",
      }),
      { method: "GET", token: input.accessToken },
    );
    const display = body.display_phone_number;
    if (typeof display !== "string" || !display) {
      throw new MetaOnboardingError("number_details", 502, "Meta did not return the number");
    }
    return {
      displayNumber: display,
      verifiedName: typeof body.verified_name === "string" ? body.verified_name : null,
    };
  }

  async subscribeApp(input: { wabaId: string; accessToken: string }) {
    await this.call(
      "subscribe_app",
      this.url(`${encodeURIComponent(input.wabaId)}/subscribed_apps`),
      {
        method: "POST",
        token: input.accessToken,
      },
    );
  }

  async registerNumber(input: { phoneNumberId: string; pin: string; accessToken: string }) {
    await this.call(
      "register_number",
      this.url(`${encodeURIComponent(input.phoneNumberId)}/register`),
      {
        method: "POST",
        token: input.accessToken,
        body: { messaging_product: "whatsapp", pin: input.pin },
      },
    );
  }
}
