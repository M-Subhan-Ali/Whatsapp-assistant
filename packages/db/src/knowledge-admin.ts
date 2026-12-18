import { and, eq, ne, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { knowledgeItems } from "./schema.ts";

/**
 * The owner's edits to the menu and knowledge the assistant answers from. Changes apply to the
 * very next customer message: the assistant reads these entries fresh on every turn.
 * Everything runs inside withTenant, so a business only touches its own entries.
 */

export type EditableKind = "menu_item" | "service" | "faq" | "policy";

export type ItemInput = {
  kind: EditableKind;
  name: string;
  description: string | null;
  priceMinor: number | null;
  durationMinutes: number | null;
  bufferMinutes: number;
  available: boolean;
  /** Customer nicknames. Other data already stored on the entry (such as a category) is kept. */
  data: { aliases?: string[] };
};

export type KnowledgeRow = typeof knowledgeItems.$inferSelect;

export async function getItem(tx: Tx, id: string): Promise<KnowledgeRow | null> {
  const [row] = await tx.select().from(knowledgeItems).where(eq(knowledgeItems.id, id));
  return row ?? null;
}

/** Is another entry of the same kind already called this (ignoring case)? */
async function nameTaken(tx: Tx, kind: string, name: string, exceptId?: string) {
  const [row] = await tx
    .select({ id: knowledgeItems.id })
    .from(knowledgeItems)
    .where(
      and(
        eq(knowledgeItems.kind, kind as KnowledgeRow["kind"]),
        sql`lower(${knowledgeItems.name}) = lower(${name})`,
        exceptId ? ne(knowledgeItems.id, exceptId) : undefined,
      ),
    )
    .limit(1);
  return !!row;
}

export type CreateResult = { ok: true; id: string } | { ok: false; error: "duplicate_name" };

export async function createItem(
  tx: Tx,
  clientId: string,
  input: ItemInput,
): Promise<CreateResult> {
  if (await nameTaken(tx, input.kind, input.name)) return { ok: false, error: "duplicate_name" };
  const [row] = await tx
    .insert(knowledgeItems)
    .values({
      clientId,
      kind: input.kind,
      name: input.name,
      description: input.description,
      priceMinor: input.priceMinor,
      durationMinutes: input.durationMinutes,
      bufferMinutes: input.bufferMinutes,
      available: input.available,
      data: input.data.aliases?.length ? { aliases: input.data.aliases } : {},
    })
    .returning({ id: knowledgeItems.id });
  return { ok: true, id: row!.id };
}

export type UpdateResult =
  { ok: true } | { ok: false; error: "not_found" | "duplicate_name" | "wrong_kind" };

/** Edits an entry. Its kind cannot change: a menu item stays a menu item. */
export async function updateItem(tx: Tx, id: string, input: ItemInput): Promise<UpdateResult> {
  const existing = await getItem(tx, id);
  if (!existing) return { ok: false, error: "not_found" };
  if (existing.kind !== input.kind) return { ok: false, error: "wrong_kind" };
  if (await nameTaken(tx, input.kind, input.name, id)) {
    return { ok: false, error: "duplicate_name" };
  }

  // Keep whatever else is stored on the entry; only the nicknames come from the form.
  const rest = Object.fromEntries(
    Object.entries((existing.data ?? {}) as Record<string, unknown>).filter(
      ([key]) => key !== "aliases",
    ),
  );
  const data = input.data.aliases?.length ? { ...rest, aliases: input.data.aliases } : rest;

  await tx
    .update(knowledgeItems)
    .set({
      name: input.name,
      description: input.description,
      priceMinor: input.priceMinor,
      durationMinutes: input.durationMinutes,
      bufferMinutes: input.bufferMinutes,
      available: input.available,
      data,
      updatedAt: sql`now()`,
    })
    .where(eq(knowledgeItems.id, id));
  return { ok: true };
}

/** "Sold out" / "back in stock": shows or hides one entry from customers. */
export async function setItemAvailable(
  tx: Tx,
  id: string,
  available: boolean,
): Promise<{ ok: boolean }> {
  const rows = await tx
    .update(knowledgeItems)
    .set({ available, updatedAt: sql`now()` })
    .where(eq(knowledgeItems.id, id))
    .returning({ id: knowledgeItems.id });
  return { ok: rows.length > 0 };
}

export const HOURS_NAME = "Opening hours";

/** The business's opening hours entry, if it has one. */
export async function getHours(tx: Tx): Promise<KnowledgeRow | null> {
  const [row] = await tx
    .select()
    .from(knowledgeItems)
    .where(eq(knowledgeItems.kind, "hours"))
    .orderBy(knowledgeItems.createdAt)
    .limit(1);
  return row ?? null;
}

/**
 * Saves the opening hours: one entry per business, created the first time and updated after.
 * `description` is the week in words, which is what the assistant reads out to customers.
 */
export async function saveHours(
  tx: Tx,
  clientId: string,
  hours: { week: unknown; description: string },
): Promise<void> {
  const existing = await getHours(tx);
  if (existing) {
    await tx
      .update(knowledgeItems)
      .set({
        description: hours.description,
        data: { week: hours.week },
        available: true,
        updatedAt: sql`now()`,
      })
      .where(eq(knowledgeItems.id, existing.id));
    return;
  }
  await tx.insert(knowledgeItems).values({
    clientId,
    kind: "hours",
    name: HOURS_NAME,
    description: hours.description,
    data: { week: hours.week },
  });
}
