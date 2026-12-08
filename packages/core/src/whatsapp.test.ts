import { test } from "node:test";
import assert from "node:assert/strict";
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
