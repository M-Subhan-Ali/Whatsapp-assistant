import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./app.ts";
import { signBody } from "./signature.ts";

const ingested: { tenant: unknown; messages: unknown[] }[] = [];
let failIngest = false;
const statusCalls: { tenant: unknown; updates: unknown[] }[] = [];
const app = createApp({
  ingest: async (tenant, messages) => {
    if (failIngest) throw new Error("db down");
    ingested.push({ tenant, messages });
  },
  verifyToken: "secret-token",
  appSecret: "app-secret",
  ingestStatuses: async (tenant, updates) => {
    statusCalls.push({ tenant, updates });
  },
  resolveTenant: async (id) =>
    id === "known-number" ? { clientId: "c1", phoneNumberId: "p1" } : null,
});
const url = (q: string) => `/webhook?${q}`;

test("GET /health returns ok", async () => {
  const res = await app.request("/health");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
});

test("webhook verification echoes the challenge", async () => {
  const res = await app.request(
    url("hub.mode=subscribe&hub.verify_token=secret-token&hub.challenge=12345"),
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "12345");
});

test("webhook verification rejects a wrong token", async () => {
  const res = await app.request(
    url("hub.mode=subscribe&hub.verify_token=wrong-token&hub.challenge=12345"),
  );
  assert.equal(res.status, 403);
});

test("webhook verification rejects a wrong mode or missing params", async () => {
  const badMode = await app.request(
    url("hub.mode=unsubscribe&hub.verify_token=secret-token&hub.challenge=1"),
  );
  assert.equal(badMode.status, 403);
  const missing = await app.request("/webhook");
  assert.equal(missing.status, 403);
});

const payloadFor = (phoneNumberId: string) =>
  JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba",
        changes: [{ field: "messages", value: { metadata: { phone_number_id: phoneNumberId } } }],
      },
    ],
  });

const post = (body: string, signature?: string) =>
  app.request("/webhook", {
    method: "POST",
    body,
    headers: signature ? { "x-hub-signature-256": signature } : {},
  });

test("POST /webhook accepts a correctly signed body", async () => {
  const body = payloadFor("known-number");
  const res = await post(body, signBody(body, "app-secret"));
  assert.equal(res.status, 200);
});

test("POST /webhook rejects a missing signature", async () => {
  assert.equal((await post("{}")).status, 401);
});

test("POST /webhook rejects a wrong signature", async () => {
  assert.equal((await post("{}", signBody("{}", "wrong-secret"))).status, 401);
});

test("POST /webhook rejects a body changed after signing", async () => {
  const sig = signBody('{"a":1}', "app-secret");
  assert.equal((await post('{"a":2}', sig)).status, 401);
});

test("POST /webhook returns 400 for a signed body that is not JSON", async () => {
  const body = "not json";
  assert.equal((await post(body, signBody(body, "app-secret"))).status, 400);
});

const signed = (body: string) => post(body, signBody(body, "app-secret"));

test("POST /webhook returns 404 for an unknown phone_number_id", async () => {
  assert.equal((await signed(payloadFor("stranger"))).status, 404);
});

test("POST /webhook accepts a payload when at least one number is known", async () => {
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          { value: { metadata: { phone_number_id: "stranger" } } },
          { value: { metadata: { phone_number_id: "known-number" } } },
        ],
      },
    ],
  });
  assert.equal((await signed(body)).status, 200);
});

test("POST /webhook returns 400 for a payload that is not a WhatsApp event", async () => {
  assert.equal((await signed(JSON.stringify({ object: "page", entry: [] }))).status, 400);
  assert.equal((await signed("{}")).status, 400);
});

const messagePayload = (id: string) =>
  JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: "known-number" },
              contacts: [{ wa_id: "923001112222", profile: { name: "Ali" } }],
              messages: [
                {
                  id,
                  from: "923001112222",
                  timestamp: "1765000000",
                  type: "text",
                  text: { body: "salam, menu?" },
                },
              ],
            },
          },
        ],
      },
    ],
  });

test("POST /webhook hands inbound messages to ingest with the tenant", async () => {
  ingested.length = 0;
  const res = await signed(messagePayload("wamid.1"));
  assert.equal(res.status, 200);
  assert.equal(ingested.length, 1);
  assert.deepEqual(ingested[0]!.tenant, { clientId: "c1", phoneNumberId: "p1" });
  const msg = ingested[0]!.messages[0] as Record<string, unknown>;
  assert.equal(msg.waMessageId, "wamid.1");
  assert.equal(msg.from, "923001112222");
  assert.equal(msg.profileName, "Ali");
  assert.equal(msg.text, "salam, menu?");
});

test("POST /webhook returns 500 when storing fails so Meta retries", async () => {
  failIngest = true;
  try {
    assert.equal((await signed(messagePayload("wamid.2"))).status, 500);
  } finally {
    failIngest = false;
  }
});

test("POST /webhook hands status updates to ingestStatuses", async () => {
  statusCalls.length = 0;
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: "known-number" },
              statuses: [
                {
                  id: "wamid.out1",
                  status: "delivered",
                  pricing: {
                    billable: false,
                    pricing_model: "PMP",
                    category: "service",
                    type: "free_customer_service",
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  assert.equal((await signed(body)).status, 200);
  assert.equal(statusCalls.length, 1);
  assert.deepEqual(statusCalls[0]!.updates, [
    {
      waMessageId: "wamid.out1",
      status: "delivered",
      pricingCategory: "service",
      pricingType: "free_customer_service",
      billable: false,
      pricingModel: "PMP",
      error: undefined,
    },
  ]);
});
