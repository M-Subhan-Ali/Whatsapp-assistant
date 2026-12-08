// The only place the product talks to WhatsApp. Everything else uses this interface,
// so the real Meta client can be switched on later without touching product code.

export type SendTextInput = {
  waPhoneNumberId: string; // the business number's Meta phone_number_id
  to: string; // customer's WhatsApp id (phone number)
  text: string;
  /** Token for this business number. Falls back to the client default when absent. */
  accessToken?: string;
};

export type SendResult = { waMessageId: string };

export interface WhatsAppClient {
  sendText(input: SendTextInput): Promise<SendResult>;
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
  private counter = 0;

  async sendText(input: SendTextInput): Promise<SendResult> {
    this.sent.push(input);
    this.counter += 1;
    return { waMessageId: `fake.${Date.now().toString(36)}.${this.counter}` };
  }
}

type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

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

  async sendText(input: SendTextInput): Promise<SendResult> {
    const token = input.accessToken ?? this.accessToken;
    if (!token) throw new WhatsAppSendError("No WhatsApp access token available", 401);
    const res = await this.fetchFn(
      `https://graph.facebook.com/${this.apiVersion}/${input.waPhoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: input.to,
          type: "text",
          text: { body: input.text },
        }),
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
