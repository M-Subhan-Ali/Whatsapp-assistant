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
