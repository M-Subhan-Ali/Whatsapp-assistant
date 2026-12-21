import { STATUS_VALUES } from "@app/db";
import type { DeliveryStatus, InboundMessage, StatusUpdate } from "@app/db";
import { z } from "zod";

// Only the fields we route on are required; the rest of Meta's payload is passed through.
const payloadSchema = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(
    z.object({
      id: z.string().optional(),
      changes: z.array(
        z.object({
          field: z.string().optional(),
          value: z
            .object({ metadata: z.object({ phone_number_id: z.string().min(1) }) })
            .passthrough(),
        }),
      ),
    }),
  ),
});

export type WebhookChange = {
  waPhoneNumberId: string;
  value: Record<string, unknown>;
};

/** Flattens a webhook payload into its changes, or null if it is not a WhatsApp payload. */
export function parseWebhook(payload: unknown): WebhookChange[] | null {
  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  return parsed.data.entry.flatMap((e) =>
    e.changes.map((c) => ({
      waPhoneNumberId: c.value.metadata.phone_number_id,
      value: c.value,
    })),
  );
}

const messageSchema = z
  .object({
    id: z.string().min(1),
    from: z.string().min(1),
    timestamp: z.string().optional(),
    type: z.string().min(1),
    text: z.object({ body: z.string() }).optional(),
    // A tap on a button or a list row. We keep the visible label as the customer's words.
    interactive: z
      .object({
        button_reply: z.object({ id: z.string(), title: z.string() }).optional(),
        list_reply: z.object({ id: z.string(), title: z.string() }).optional(),
      })
      .optional(),
  })
  .passthrough();

const valueSchema = z
  .object({
    contacts: z
      .array(z.object({ wa_id: z.string(), profile: z.object({ name: z.string() }).optional() }))
      .optional(),
    messages: z.array(messageSchema).optional(),
  })
  .passthrough();

/** Pulls the customer messages out of one change. Status updates are not included. */
export function extractInboundMessages(value: Record<string, unknown>): InboundMessage[] {
  const parsed = valueSchema.safeParse(value);
  if (!parsed.success) return [];
  const names = new Map(parsed.data.contacts?.map((c) => [c.wa_id, c.profile?.name]));
  return (parsed.data.messages ?? []).map((m) => {
    const seconds = Number(m.timestamp);
    return {
      waMessageId: m.id,
      from: m.from,
      profileName: names.get(m.from),
      type: m.type,
      text: m.text?.body ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title,
      sentAt: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date(),
      raw: m,
    };
  });
}

const statusSchema = z
  .object({
    id: z.string().min(1),
    status: z.string(),
    pricing: z
      .object({
        billable: z.boolean().optional(),
        pricing_model: z.string().optional(),
        category: z.string().optional(),
        type: z.string().optional(),
      })
      .optional(),
    errors: z
      .array(z.object({ code: z.number().optional(), title: z.string().optional() }).passthrough())
      .optional(),
  })
  .passthrough();

const statusValueSchema = z.object({ statuses: z.array(statusSchema).optional() }).passthrough();

/** Pulls delivery status updates (sent, delivered, read, failed) out of one change. */
export function extractStatusUpdates(value: Record<string, unknown>): StatusUpdate[] {
  const parsed = statusValueSchema.safeParse(value);
  if (!parsed.success) return [];
  const out: StatusUpdate[] = [];
  for (const s of parsed.data.statuses ?? []) {
    if (!(STATUS_VALUES as readonly string[]).includes(s.status)) continue;
    const err = s.errors?.[0];
    out.push({
      waMessageId: s.id,
      status: s.status as DeliveryStatus,
      pricingCategory: s.pricing?.category,
      pricingType: s.pricing?.type,
      billable: s.pricing?.billable,
      pricingModel: s.pricing?.pricing_model,
      error: err
        ? `whatsapp_${err.code ?? "error"}${err.title ? `: ${err.title}` : ""}`
        : undefined,
    });
  }
  return out;
}
