// The only place the product talks to WhatsApp. Everything else uses this interface,
// so the real Meta client can be switched on later without touching product code.

import type { Interactive } from "./interactive.ts";

export type SendTextInput = {
  waPhoneNumberId: string; // the business number's Meta phone_number_id
  to: string; // customer's WhatsApp id (phone number)
  text: string;
  /** Token for this business number. Falls back to the client default when absent. */
  accessToken?: string;
};

export type SendInteractiveInput = {
  waPhoneNumberId: string;
  to: string;
  /** Buttons or a list, already trimmed to WhatsApp's limits (see normalizeInteractive). */
  interactive: Interactive;
  accessToken?: string;
};

export type SendResult = { waMessageId: string };

export interface WhatsAppClient {
  sendText(input: SendTextInput): Promise<SendResult>;
  sendInteractive(input: SendInteractiveInput): Promise<SendResult>;
}

export class WhatsAppSendError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(message: string, status: number) {
    super(message);
    this.name = "WhatsAppSendError";
    this.status = status;
    this.retryable = status === 429 || status >= 500;
  }
}

/** Development stand-in: records messages instead of sending them. */
export class FakeWhatsAppClient implements WhatsAppClient {
  readonly sent: SendTextInput[] = [];
  readonly sentInteractive: SendInteractiveInput[] = [];
  private counter = 0;

  async sendText(input: SendTextInput): Promise<SendResult> {
    this.sent.push(input);
    return { waMessageId: this.nextId() };
  }

  async sendInteractive(input: SendInteractiveInput): Promise<SendResult> {
    this.sentInteractive.push(input);
    return { waMessageId: this.nextId() };
  }

  private nextId(): string {
    this.counter += 1;
    return `fake.${Date.now().toString(36)}.${this.counter}`;
  }
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** The `interactive` object Meta expects for each kind of message. */
export function toCloudApiInteractive(input: Interactive): Record<string, unknown> {
  if (input.kind === "buttons") {
    return {
      type: "button",
      body: { text: input.body },
      action: {
        buttons: input.buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })),
      },
    };
  }
  return {
    type: "list",
    body: { text: input.body },
    action: {
      button: input.buttonText,
      sections: [
        {
          rows: input.rows.map((r) => ({
            id: r.id,
            title: r.title,
            ...(r.description ? { description: r.description } : {}),
          })),
        },
      ],
    },
  };
}

/** Real client for Meta's WhatsApp Cloud API. */
export class CloudApiWhatsAppClient implements WhatsAppClient {
  private readonly accessToken: string | undefined;
  private readonly apiVersion: string;
  private readonly fetchFn: FetchFn;

  constructor(opts: { accessToken?: string; apiVersion?: string; fetchFn?: FetchFn }) {
    this.accessToken = opts.accessToken;
    this.apiVersion = opts.apiVersion ?? "v21.0";
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  sendText(input: SendTextInput): Promise<SendResult> {
    return this.post(input.waPhoneNumberId, input.accessToken, {
      messaging_product: "whatsapp",
      to: input.to,
      type: "text",
      text: { body: input.text },
    });
  }

  sendInteractive(input: SendInteractiveInput): Promise<SendResult> {
    return this.post(input.waPhoneNumberId, input.accessToken, {
      messaging_product: "whatsapp",
      to: input.to,
      type: "interactive",
      interactive: toCloudApiInteractive(input.interactive),
    });
  }

  private async post(
    waPhoneNumberId: string,
    perSendToken: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<SendResult> {
    const token = perSendToken ?? this.accessToken;
    if (!token) throw new WhatsAppSendError("No WhatsApp access token available", 401);
    const res = await this.fetchFn(
      `https://graph.facebook.com/${this.apiVersion}/${waPhoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      throw new WhatsAppSendError(`WhatsApp send failed: ${res.status}`, res.status);
    }
    const data = (await res.json()) as { messages?: { id: string }[] };
    const id = data.messages?.[0]?.id;
    if (!id) throw new WhatsAppSendError("WhatsApp send returned no message id", 502);
    return { waMessageId: id };
  }
}
