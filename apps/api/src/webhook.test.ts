import { test } from "node:test";
import assert from "node:assert/strict";
import { extractInboundMessages, extractStatusUpdates } from "./webhook.ts";

test("extracts text messages with the customer's profile name", () => {
  const out = extractInboundMessages({
    metadata: { phone_number_id: "1" },
    contacts: [{ wa_id: "92300", profile: { name: "Ali" } }],
    messages: [
      { id: "w1", from: "92300", timestamp: "1765000000", type: "text", text: { body: "hi" } },
    ],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0]!.profileName, "Ali");
  assert.equal(out[0]!.text, "hi");
  assert.equal(out[0]!.sentAt.getTime(), 1765000000 * 1000);
});

test("keeps non-text messages (audio) without a body", () => {
  const out = extractInboundMessages({
    metadata: { phone_number_id: "1" },
    messages: [{ id: "w2", from: "92300", type: "audio", audio: { id: "media-1" } }],
  });
  assert.equal(out[0]!.type, "audio");
  assert.equal(out[0]!.text, undefined);
  assert.deepEqual((out[0]!.raw as { audio: unknown }).audio, { id: "media-1" });
});

test("status updates produce no inbound messages", () => {
  const out = extractInboundMessages({
    metadata: { phone_number_id: "1" },
    statuses: [{ id: "w3", status: "delivered" }],
  });
  assert.deepEqual(out, []);
});

test("extracts delivery statuses with pricing", () => {
  const out = extractStatusUpdates({
    metadata: { phone_number_id: "1" },
    statuses: [
      {
        id: "w10",
        status: "sent",
        pricing: { billable: true, pricing_model: "PMP", category: "utility", type: "regular" },
      },
      { id: "w11", status: "read" },
    ],
  });
  assert.equal(out.length, 2);
  assert.equal(out[0]!.pricingCategory, "utility");
  assert.equal(out[0]!.pricingType, "regular");
  assert.equal(out[1]!.status, "read");
});

test("a failed status carries the error code and title", () => {
  const out = extractStatusUpdates({
    statuses: [
      { id: "w12", status: "failed", errors: [{ code: 131047, title: "Re-engagement message" }] },
    ],
  });
  assert.equal(out[0]!.error, "whatsapp_131047: Re-engagement message");
});

test("unknown status values and customer messages produce no status updates", () => {
  assert.deepEqual(extractStatusUpdates({ statuses: [{ id: "w13", status: "deleted" }] }), []);
  assert.deepEqual(
    extractStatusUpdates({ messages: [{ id: "w14", from: "1", type: "text" }] }),
    [],
  );
});

test("a tapped button becomes the customer's words", () => {
  const out = extractInboundMessages({
    metadata: { phone_number_id: "1" },
    messages: [
      {
        id: "w4",
        from: "92300",
        type: "interactive",
        interactive: {
          type: "button_reply",
          button_reply: { id: "confirm_yes", title: "Yes, confirm" },
        },
      },
    ],
  });
  assert.equal(out[0]!.type, "interactive");
  assert.equal(out[0]!.text, "Yes, confirm");
  assert.ok((out[0]!.raw as { interactive: unknown }).interactive); // the id is kept in raw
});

test("a tapped list row becomes the customer's words", () => {
  const out = extractInboundMessages({
    metadata: { phone_number_id: "1" },
    messages: [
      {
        id: "w5",
        from: "92300",
        type: "interactive",
        interactive: {
          type: "list_reply",
          list_reply: { id: "item-1", title: "Chicken Biryani", description: "Rs 450" },
        },
      },
    ],
  });
  assert.equal(out[0]!.text, "Chicken Biryani");
});

test("a status carries whether Meta bills for it, and how", () => {
  const status = (pricing: object) =>
    extractStatusUpdates({
      statuses: [{ id: "wamid.P", status: "sent", pricing }],
    } as Record<string, unknown>)[0]!;

  const paid = status({
    billable: true,
    pricing_model: "PMP",
    category: "utility",
    type: "regular",
  });
  assert.equal(paid.billable, true);
  assert.equal(paid.pricingModel, "PMP");

  const free = status({
    billable: false,
    pricing_model: "PMP",
    category: "service",
    type: "free_customer_service",
  });
  assert.equal(free.billable, false);

  // Older or partial payloads: nothing is assumed.
  const bare = status({ category: "utility" });
  assert.equal(bare.billable, undefined);
  assert.equal(bare.pricingModel, undefined);
});
