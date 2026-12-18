// The only place the product talks to WhatsApp. Everything else uses this interface,
// so the real Meta client can be switched on later without touching product code.

import { createHash } from "node:crypto";
import type { Interactive } from "./interactive.ts";
import { MAX_MEDIA_BYTES } from "./media.ts";

/** Both steps of a media download must finish within this long, or the job is retried. */
const MEDIA_TIMEOUT_MS = 20_000;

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

/** A pre-approved message. The only kind WhatsApp allows outside the 24-hour window. */
export type SendTemplateInput = {
  waPhoneNumberId: string;
  to: string;
  /** The template's name at Meta. */
  name: string;
  /** Language code the template was approved in, like "en" or "ur". */
  language: string;
  /** Values for {{1}}, {{2}}... in the body, in order. */
  params: string[];
  accessToken?: string;
};

export type SendResult = { waMessageId: string };

export type DownloadMediaInput = {
  /** Meta's media id, from the inbound message. */
  mediaId: string;
  accessToken?: string;
};

export type DownloadedMedia = {
  data: Uint8Array;
  mimeType: string;
};

export interface WhatsAppClient {
  sendText(input: SendTextInput): Promise<SendResult>;
  sendInteractive(input: SendInteractiveInput): Promise<SendResult>;
  sendTemplate(input: SendTemplateInput): Promise<SendResult>;
  /** Fetches a voice note or other file the customer sent. Throws WhatsAppMediaError. */
  downloadMedia(input: DownloadMediaInput): Promise<DownloadedMedia>;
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

/**
 * A failed media download. `retryable` is true for rate limits and server errors, which are
 * worth another try; a missing, expired, oversized or corrupt file is not.
 */
export class WhatsAppMediaError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(message: string, status: number) {
    super(message);
    this.name = "WhatsAppMediaError";
    this.status = status;
    this.retryable = status === 429 || status >= 500;
  }
}

/** Development stand-in: records messages instead of sending them. */
export class FakeWhatsAppClient implements WhatsAppClient {
  readonly sent: SendTextInput[] = [];
  readonly sentInteractive: SendInteractiveInput[] = [];
  readonly sentTemplates: SendTemplateInput[] = [];
  /** Files "uploaded by customers", by media id. Add one with addMedia(). */
  private readonly media = new Map<string, DownloadedMedia>();
  private counter = 0;

  addMedia(mediaId: string, media: DownloadedMedia): void {
    this.media.set(mediaId, media);
  }

  async downloadMedia(input: DownloadMediaInput): Promise<DownloadedMedia> {
    const found = this.media.get(input.mediaId);
    if (!found) throw new WhatsAppMediaError(`unknown media ${input.mediaId}`, 404);
    // A fresh copy each time, like a real download: callers may wipe the bytes after use.
    return { data: new Uint8Array(found.data), mimeType: found.mimeType };
  }

  async sendText(input: SendTextInput): Promise<SendResult> {
    this.sent.push(input);
    return { waMessageId: this.nextId() };
  }

  async sendInteractive(input: SendInteractiveInput): Promise<SendResult> {
    this.sentInteractive.push(input);
    return { waMessageId: this.nextId() };
  }

  async sendTemplate(input: SendTemplateInput): Promise<SendResult> {
    this.sentTemplates.push(input);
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

  sendTemplate(input: SendTemplateInput): Promise<SendResult> {
    return this.post(input.waPhoneNumberId, input.accessToken, {
      messaging_product: "whatsapp",
      to: input.to,
      type: "template",
      template: {
        name: input.name,
        language: { code: input.language },
        components: [
          {
            type: "body",
            parameters: input.params.map((text) => ({ type: "text", text })),
          },
        ],
      },
    });
  }

  /**
   * Meta hands out media in two steps: ask for the file by id to get a link that lives for
   * about five minutes, then fetch that link with the same token. The file is held in memory
   * only; nothing is written to disk.
   */
  async downloadMedia(input: DownloadMediaInput): Promise<DownloadedMedia> {
    const token = input.accessToken ?? this.accessToken;
    if (!token) throw new WhatsAppMediaError("No WhatsApp access token available", 401);
    const headers = { authorization: `Bearer ${token}` };
    const signal = () => AbortSignal.timeout(MEDIA_TIMEOUT_MS);

    const lookup = await this.fetchFn(
      `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(input.mediaId)}`,
      { headers, signal: signal() },
    );
    if (!lookup.ok) {
      throw new WhatsAppMediaError(`WhatsApp media lookup failed: ${lookup.status}`, lookup.status);
    }
    const info = (await lookup.json()) as {
      url?: string;
      mime_type?: string;
      sha256?: string;
      file_size?: number;
    };
    // The token goes to this link, so never to anything that is not HTTPS.
    if (!info.url?.startsWith("https://")) {
      throw new WhatsAppMediaError("WhatsApp media has no usable download link", 502);
    }
    if (typeof info.file_size === "number" && info.file_size > MAX_MEDIA_BYTES) {
      throw new WhatsAppMediaError("media is too large", 413);
    }

    const file = await this.fetchFn(info.url, { headers, signal: signal() });
    if (!file.ok) {
      throw new WhatsAppMediaError(`WhatsApp media download failed: ${file.status}`, file.status);
    }
    const data = new Uint8Array(await file.arrayBuffer());
    if (data.byteLength > MAX_MEDIA_BYTES) throw new WhatsAppMediaError("media is too large", 413);
    if (info.sha256 && createHash("sha256").update(data).digest("hex") !== info.sha256) {
      // Damaged in transit. Fetching again gives the same file id, so this is not retried here.
      throw new WhatsAppMediaError("downloaded media failed its checksum", 422);
    }
    return {
      data,
      mimeType: info.mime_type ?? file.headers.get("content-type") ?? "application/octet-stream",
    };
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
