import { test } from "node:test";
import assert from "node:assert/strict";
import type { Interactive } from "./interactive.ts";
import { CloudApiWhatsAppClient, FakeWhatsAppClient, WhatsAppSendError } from "./whatsapp.ts";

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
