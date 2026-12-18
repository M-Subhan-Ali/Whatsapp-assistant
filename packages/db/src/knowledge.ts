import { and, asc, eq } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { knowledgeItems } from "./schema.ts";

export type KnowledgeKind = (typeof knowledgeItems.$inferSelect)["kind"];

export type KnowledgeInput = {
  kind: KnowledgeKind;
  name: string;
  description?: string;
  /** Integer minor units (paisa), never floats. */
  priceMinor?: number;
  durationMinutes?: number;
  /** Services: minutes kept free after each booking. Defaults to none. */
  bufferMinutes?: number;
  available?: boolean;
  data?: Record<string, unknown>;
};

export type ImportResult = { inserted: number; updated: number; disabled: number };

/**
 * Syncs a client's knowledge items from a list. Items are matched by (kind, name):
 * existing ones are updated, new ones inserted. With `prune`, items missing from the
 * list are marked unavailable rather than deleted, so past orders keep their reference.
 * Call inside withTenant so row-level security applies.
 */
export async function importKnowledge(
  tx: Tx,
  clientId: string,
  items: KnowledgeInput[],
  opts: { prune?: boolean } = {},
): Promise<ImportResult> {
  for (const item of items) {
    if (!item.name.trim()) throw new Error("knowledge item needs a name");
    if (
      item.priceMinor !== undefined &&
      (!Number.isInteger(item.priceMinor) || item.priceMinor < 0)
    ) {
      throw new Error(`price for "${item.name}" must be a non-negative integer (minor units)`);
    }
  }

  const existing = await tx
    .select()
    .from(knowledgeItems)
    .where(eq(knowledgeItems.clientId, clientId));
  const key = (kind: string, name: string) => `${kind}\u0000${name.trim().toLowerCase()}`;
  const byKey = new Map(existing.map((row) => [key(row.kind, row.name), row]));
  const seen = new Set<string>();
  const result: ImportResult = { inserted: 0, updated: 0, disabled: 0 };

  for (const item of items) {
    const k = key(item.kind, item.name);
    if (seen.has(k)) throw new Error(`duplicate knowledge item: ${item.kind} "${item.name}"`);
    seen.add(k);

    const values = {
      description: item.description ?? null,
      priceMinor: item.priceMinor ?? null,
      durationMinutes: item.durationMinutes ?? null,
      bufferMinutes: item.bufferMinutes ?? 0,
      available: item.available ?? true,
      data: item.data ?? {},
    };
    const found = byKey.get(k);
    if (found) {
      await tx
        .update(knowledgeItems)
        .set({ ...values, name: item.name.trim(), updatedAt: new Date() })
        .where(eq(knowledgeItems.id, found.id));
      result.updated++;
    } else {
      await tx
        .insert(knowledgeItems)
        .values({ clientId, kind: item.kind, name: item.name.trim(), ...values });
      result.inserted++;
    }
  }

  if (opts.prune) {
    for (const row of existing) {
      if (row.available && !seen.has(key(row.kind, row.name))) {
        await tx
          .update(knowledgeItems)
          .set({ available: false, updatedAt: new Date() })
          .where(eq(knowledgeItems.id, row.id));
        result.disabled++;
      }
    }
  }
  return result;
}

/** Lists a client's knowledge items, optionally one kind, available ones only by default. */
export function listKnowledge(
  tx: Tx,
  opts: { kind?: KnowledgeKind; includeUnavailable?: boolean } = {},
) {
  const filters = [];
  if (opts.kind) filters.push(eq(knowledgeItems.kind, opts.kind));
  if (!opts.includeUnavailable) filters.push(eq(knowledgeItems.available, true));
  return tx
    .select()
    .from(knowledgeItems)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(asc(knowledgeItems.kind), asc(knowledgeItems.name));
}
