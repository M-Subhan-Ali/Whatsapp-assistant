import { test } from "node:test";
import assert from "node:assert/strict";
import type { Interactive } from "./interactive.ts";
import { createHash } from "node:crypto";
import { MAX_MEDIA_BYTES } from "./media.ts";
import {
  CloudApiWhatsAppClient,
  FakeWhatsAppClient,
  WhatsAppMediaError,
  WhatsAppSendError,
} from "./whatsapp.ts";

const input = { waPhoneNumberId: "111", to: "92300", text: "hi" };

test("fake client records messages and returns an id", async () => {
  const fake = new FakeWhatsAppClient();
  const res = await fake.sendText(input);
  assert.match(res.waMessageId, /^fake\./);
  assert.deepEqual(fake.sent, [input]);
});

test("cloud client posts the right request and returns the message id", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const client = new CloudApiWhatsAppClient({
    accessToken: "tok",
    fetchFn: async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ messages: [{ id: "wamid.X" }] }), { status: 200 });
    },
  });
  const res = await client.sendText(input);
  assert.equal(res.waMessageId, "wamid.X");
  assert.equal(seen!.url, "https://graph.facebook.com/v21.0/111/messages");
  assert.equal((seen!.init.headers as Record<string, string>).authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(seen!.init.body as string), {
    messaging_product: "whatsapp",
    to: "92300",
    type: "text",
    text: { body: "hi" },
  });
});

test("cloud client sends a template in Meta's format", async () => {
  let body: unknown;
  const client = new CloudApiWhatsAppClient({
    accessToken: "tok",
    fetchFn: async (_url, init) => {
      body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ messages: [{ id: "wamid.T" }] }), { status: 200 });
    },
  });
  const res = await client.sendTemplate({
    waPhoneNumberId: "111",
    to: "92300",
    name: "owner_new_order",
    language: "ur",
    params: ["Ali", "3", "Rs 1,200"],
  });
  assert.equal(res.waMessageId, "wamid.T");
  assert.deepEqual(body, {
    messaging_product: "whatsapp",
    to: "92300",
    type: "template",
    template: {
      name: "owner_new_order",
      language: { code: "ur" },
      components: [
        {
          type: "body",
          parameters: [
            { type: "text", text: "Ali" },
            { type: "text", text: "3" },
            { type: "text", text: "Rs 1,200" },
          ],
        },
      ],
    },
  });
});

test("fake client records templates separately", async () => {
  const fake = new FakeWhatsAppClient();
  await fake.sendTemplate({ waPhoneNumberId: "1", to: "2", name: "n", language: "en", params: [] });
  assert.equal(fake.sentTemplates.length, 1);
  assert.equal(fake.sent.length, 0);
});

test("cloud client marks 5xx and 429 as retryable, 4xx as not", async () => {
  const make = (status: number) =>
    new CloudApiWhatsAppClient({
      accessToken: "t",
      fetchFn: async () => new Response("{}", { status }),
    });
  for (const [status, retryable] of [
    [500, true],
    [429, true],
    [400, false],
    [401, false],
  ] as const) {
    await assert.rejects(make(status).sendText(input), (e: unknown) => {
      return e instanceof WhatsAppSendError && e.retryable === retryable && e.status === status;
    });
  }
});

test("cloud client prefers the per-send token and errors with none", async () => {
  let auth = "";
  const fetchFn = async (_u: string, init: RequestInit) => {
    auth = (init.headers as Record<string, string>).authorization!;
    return new Response(JSON.stringify({ messages: [{ id: "w" }] }), { status: 200 });
  };
  await new CloudApiWhatsAppClient({ accessToken: "default", fetchFn }).sendText({
    ...input,
    accessToken: "per-number",
  });
  assert.equal(auth, "Bearer per-number");
  await assert.rejects(
    new CloudApiWhatsAppClient({ fetchFn }).sendText(input),
    (e: unknown) => e instanceof WhatsAppSendError && !e.retryable,
  );
});

const buttons: Interactive = {
  kind: "buttons",
  body: "Total Rs 1,060",
  buttons: [
    { id: "confirm_yes", title: "Yes, confirm" },
    { id: "confirm_cancel", title: "Cancel" },
  ],
};

const list: Interactive = {
  kind: "list",
  body: "Our biryani",
  buttonText: "View menu",
  rows: [
    { id: "a", title: "Chicken Biryani", description: "Rs 450" },
    { id: "b", title: "Naan" },
  ],
};

test("fake client records interactive messages separately", async () => {
  const fake = new FakeWhatsAppClient();
  const res = await fake.sendInteractive({
    waPhoneNumberId: "111",
    to: "92300",
    interactive: buttons,
  });
  assert.match(res.waMessageId, /^fake\./);
  assert.equal(fake.sentInteractive.length, 1);
  assert.equal(fake.sent.length, 0);
});

test("cloud client sends reply buttons in Meta's format", async () => {
  let body: unknown;
  const client = new CloudApiWhatsAppClient({
    accessToken: "tok",
    fetchFn: async (_url, init) => {
      body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ messages: [{ id: "wamid.B" }] }), { status: 200 });
    },
  });
  const res = await client.sendInteractive({
    waPhoneNumberId: "111",
    to: "92300",
    interactive: buttons,
  });
  assert.equal(res.waMessageId, "wamid.B");
  assert.deepEqual(body, {
    messaging_product: "whatsapp",
    to: "92300",
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: "Total Rs 1,060" },
      action: {
        buttons: [
          { type: "reply", reply: { id: "confirm_yes", title: "Yes, confirm" } },
          { type: "reply", reply: { id: "confirm_cancel", title: "Cancel" } },
        ],
      },
    },
  });
});

test("cloud client sends a list in Meta's format, leaving out empty descriptions", async () => {
  let body: { interactive: unknown } | undefined;
  const client = new CloudApiWhatsAppClient({
    accessToken: "tok",
    fetchFn: async (_url, init) => {
      body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ messages: [{ id: "wamid.L" }] }), { status: 200 });
    },
  });
  await client.sendInteractive({ waPhoneNumberId: "111", to: "92300", interactive: list });
  assert.deepEqual(body!.interactive, {
    type: "list",
    body: { text: "Our biryani" },
    action: {
      button: "View menu",
      sections: [
        {
          rows: [
            { id: "a", title: "Chicken Biryani", description: "Rs 450" },
            { id: "b", title: "Naan" },
          ],
        },
      ],
    },
  });
});

test("interactive sends use the per-send token and fail clearly without one", async () => {
  const client = new CloudApiWhatsAppClient({ fetchFn: async () => new Response("{}") });
  await assert.rejects(
    client.sendInteractive({ waPhoneNumberId: "1", to: "2", interactive: buttons }),
    (e: unknown) => e instanceof WhatsAppSendError && e.status === 401 && !e.retryable,
  );
});

// ---------------------------------------------------------------- media download

const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const voice = new Uint8Array([79, 103, 103, 83, 1, 2, 3, 4, 5]);

/** A fake Meta: answers the lookup, then the file, and remembers every request made. */
function fakeMeta(opts: {
  info?: Record<string, unknown>;
  file?: Uint8Array;
  lookupStatus?: number;
  fileStatus?: number;
}) {
  const calls: { url: string; auth: string | null }[] = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    calls.push({ url, auth: (init.headers as Record<string, string>).authorization ?? null });
    if (calls.length === 1) {
      if (opts.lookupStatus) return new Response("{}", { status: opts.lookupStatus });
      return new Response(JSON.stringify(opts.info), { status: 200 });
    }
    if (opts.fileStatus) return new Response("", { status: opts.fileStatus });
    return new Response(opts.file ?? voice, { status: 200 });
  };
  return { calls, client: new CloudApiWhatsAppClient({ accessToken: "tok", fetchFn }) };
}

const goodInfo = (extra: Record<string, unknown> = {}) => ({
  url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1",
  mime_type: "audio/ogg; codecs=opus",
  sha256: sha(voice),
  file_size: voice.length,
  ...extra,
});

test("fake client serves media it was given, and 404s for anything else", async () => {
  const fake = new FakeWhatsAppClient();
  fake.addMedia("m1", { data: voice, mimeType: "audio/ogg; codecs=opus" });
  assert.deepEqual(await fake.downloadMedia({ mediaId: "m1" }), {
    data: voice,
    mimeType: "audio/ogg; codecs=opus",
  });
  await assert.rejects(
    fake.downloadMedia({ mediaId: "nope" }),
    (e: unknown) => e instanceof WhatsAppMediaError && e.status === 404 && !e.retryable,
  );
});

test("cloud client looks the media up, then fetches the file, both with the token", async () => {
  const meta = fakeMeta({ info: goodInfo() });
  const res = await meta.client.downloadMedia({ mediaId: "media-1" });

  assert.deepEqual(res.data, voice);
  assert.equal(res.mimeType, "audio/ogg; codecs=opus");
  assert.equal(meta.calls.length, 2);
  assert.equal(meta.calls[0]!.url, "https://graph.facebook.com/v21.0/media-1");
  assert.match(meta.calls[1]!.url, /^https:\/\/lookaside\.fbsbx\.com\//);
  assert.deepEqual(
    meta.calls.map((c) => c.auth),
    ["Bearer tok", "Bearer tok"],
  );
});

test("a media id cannot change the request path", async () => {
  const meta = fakeMeta({ info: goodInfo() });
  await meta.client.downloadMedia({ mediaId: "../12345/messages" });
  assert.equal(meta.calls[0]!.url, "https://graph.facebook.com/v21.0/..%2F12345%2Fmessages");
});

test("a file that fails its checksum is refused, and not retried", async () => {
  const meta = fakeMeta({ info: goodInfo({ sha256: "0".repeat(64) }) });
  await assert.rejects(
    meta.client.downloadMedia({ mediaId: "m" }),
    (e: unknown) => e instanceof WhatsAppMediaError && e.status === 422 && !e.retryable,
  );
});

test("a file Meta says is over 16 MB is never downloaded", async () => {
  const meta = fakeMeta({ info: goodInfo({ file_size: 20 * 1024 * 1024 }) });
  await assert.rejects(
    meta.client.downloadMedia({ mediaId: "m" }),
    (e: unknown) => e instanceof WhatsAppMediaError && e.status === 413,
  );
  assert.equal(meta.calls.length, 1); // only the lookup
});

test("a file that turns out bigger than 16 MB is refused even if Meta did not say so", async () => {
  const big = new Uint8Array(MAX_MEDIA_BYTES + 1);
  const meta = fakeMeta({ info: { url: goodInfo().url }, file: big });
  await assert.rejects(
    meta.client.downloadMedia({ mediaId: "m" }),
    (e: unknown) => e instanceof WhatsAppMediaError && e.status === 413,
  );
});

test("a download link that is not HTTPS is never fetched, so the token is not sent to it", async () => {
  const meta = fakeMeta({ info: goodInfo({ url: "http://evil.example/steal" }) });
  await assert.rejects(
    meta.client.downloadMedia({ mediaId: "m" }),
    (e: unknown) => e instanceof WhatsAppMediaError && e.status === 502,
  );
  assert.equal(meta.calls.length, 1);
  const none = fakeMeta({ info: { mime_type: "audio/ogg" } });
  await assert.rejects(none.client.downloadMedia({ mediaId: "m" }), WhatsAppMediaError);
});

test("expired or missing media is permanent; rate limits and outages are retryable", async () => {
  const failure = async (opts: Parameters<typeof fakeMeta>[0]) => {
    try {
      await fakeMeta({ info: goodInfo(), ...opts }).client.downloadMedia({ mediaId: "m" });
    } catch (e) {
      return e as WhatsAppMediaError;
    }
    throw new Error("expected a failure");
  };
  assert.equal((await failure({ lookupStatus: 404 })).retryable, false);
  assert.equal((await failure({ lookupStatus: 400 })).retryable, false);
  assert.equal((await failure({ lookupStatus: 429 })).retryable, true);
  assert.equal((await failure({ lookupStatus: 503 })).retryable, true);
  assert.equal((await failure({ fileStatus: 404 })).retryable, false);
  assert.equal((await failure({ fileStatus: 500 })).retryable, true);
});

test("a per-number token wins over the default, and with none the download fails clearly", async () => {
  const seen: (string | null)[] = [];
  const client = new CloudApiWhatsAppClient({
    accessToken: "default",
    fetchFn: async (url, init) => {
      seen.push((init.headers as Record<string, string>).authorization ?? null);
      return seen.length === 1 ? new Response(JSON.stringify(goodInfo())) : new Response(voice);
    },
  });
  await client.downloadMedia({ mediaId: "m", accessToken: "per-number" });
  assert.deepEqual(seen, ["Bearer per-number", "Bearer per-number"]);

  const bare = new CloudApiWhatsAppClient({ fetchFn: async () => new Response("{}") });
  await assert.rejects(
    bare.downloadMedia({ mediaId: "m" }),
    (e: unknown) => e instanceof WhatsAppMediaError && e.status === 401 && !e.retryable,
  );
});
