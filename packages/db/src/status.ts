import { and, eq } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { messages } from "./schema.ts";

export const STATUS_VALUES = ["sent", "delivered", "read", "failed"] as const;
export type DeliveryStatus = (typeof STATUS_VALUES)[number];

export type StatusUpdate = {
  waMessageId: string;
  status: DeliveryStatus;
  pricingCategory?: string;
  pricingType?: string;
  error?: string;
};

export type StatusResult = "updated" | "ignored" | "not_found";

// Meta can deliver statuses out of order (read before delivered), so we only move forward.
const RANK = { received: 0, queued: 0, sent: 1, delivered: 2, read: 3, failed: 99 } as const;

/**
 * Applies a delivery status to an outbound message. Statuses only move forward
 * (sent, delivered, read). 'failed' applies only before the message was delivered.
 * Pricing category and type are saved whenever Meta sends them.
 */
export async function applyStatusUpdate(tx: Tx, update: StatusUpdate): Promise<StatusResult> {
  const [current] = await tx
    .select({
      id: messages.id,
      status: messages.status,
      pricingCategory: messages.pricingCategory,
      pricingType: messages.pricingType,
    })
    .from(messages)
    .where(and(eq(messages.waMessageId, update.waMessageId), eq(messages.direction, "outbound")))
    .for("update")
    .limit(1);
  if (!current) return "not_found";

  const advances =
    update.status === "failed"
      ? current.status === "queued" || current.status === "sent"
      : RANK[update.status] > RANK[current.status];

  const pricing = {
    pricingCategory: update.pricingCategory ?? current.pricingCategory,
    pricingType: update.pricingType ?? current.pricingType,
  };
  const pricingChanged =
    pricing.pricingCategory !== current.pricingCategory ||
    pricing.pricingType !== current.pricingType;

  if (!advances && !pricingChanged) return "ignored";
  await tx
    .update(messages)
    .set({
      ...pricing,
      ...(advances
        ? {
            status: update.status,
            ...(update.status === "failed" ? { error: update.error ?? "whatsapp_failed" } : {}),
          }
        : {}),
    })
    .where(eq(messages.id, current.id));
  return "updated";
}
