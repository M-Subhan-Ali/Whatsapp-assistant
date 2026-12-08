import type { InboundMessage } from "@app/db";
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
      text: m.text?.body,
      sentAt: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date(),
      raw: m,
    };
  });
}
