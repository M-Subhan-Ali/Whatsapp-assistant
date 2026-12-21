import { and, eq } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { messages, usageEvents } from "./schema.ts";

export const STATUS_VALUES = ["sent", "delivered", "read", "failed"] as const;
export type DeliveryStatus = (typeof STATUS_VALUES)[number];

export type StatusUpdate = {
  waMessageId: string;
  status: DeliveryStatus;
  pricingCategory?: string;
  pricingType?: string;
  /** Meta says this message is charged for. Only such messages are recorded as usage. */
  billable?: boolean;
  pricingModel?: string;
  error?: string;
};

export type StatusResult = "updated" | "ignored" | "not_found";

// Meta can deliver statuses out of order (read before delivered), so we only move forward.
const RANK = { received: 0, queued: 0, sent: 1, delivered: 2, read: 3, failed: 99 } as const;

/**
 * Applies a delivery status to an outbound message. Statuses only move forward
 * (sent, delivered, read). 'failed' applies only before the message was delivered.
 * Pricing category and type are saved whenever Meta sends them.
 *
 * When Meta marks the message billable, one "wa_message" usage event is recorded for it, once,
 * however many status updates mention it. `costMicros` is its price in millionths of a USD when a
 * rate is known; otherwise the message is still counted and its price stays unknown (null).
 */
export async function applyStatusUpdate(
  tx: Tx,
  update: StatusUpdate,
  opts: { costMicros?: number | null } = {},
): Promise<StatusResult> {
  const [current] = await tx
    .select({
      id: messages.id,
      clientId: messages.clientId,
      conversationId: messages.conversationId,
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

  let recorded = false;
  if (update.billable === true) {
    const added = await tx
      .insert(usageEvents)
      .values({
        clientId: current.clientId,
        conversationId: current.conversationId,
        kind: "wa_message",
        quantity: 1,
        costMicros: opts.costMicros ?? null,
        metadata: {
          waMessageId: update.waMessageId,
          category: pricing.pricingCategory ?? null,
          type: pricing.pricingType ?? null,
          pricingModel: update.pricingModel ?? null,
        },
      })
      // The unique index on the WhatsApp message id makes a repeat a no-op.
      .onConflictDoNothing()
      .returning({ id: usageEvents.id });
    recorded = added.length > 0;
  }

  if (!advances && !pricingChanged) return recorded ? "updated" : "ignored";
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
