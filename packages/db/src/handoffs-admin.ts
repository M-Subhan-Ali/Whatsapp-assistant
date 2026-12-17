import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { handoffs } from "./schema.ts";
import { resumeConversation } from "./handoff.ts";

/**
 * The owner's view of handoffs: chats the assistant passed to a person, and the ways to close
 * them. Everything runs inside withTenant, so a business only sees its own.
 */

export type HandoffStatus = "open" | "resolved";

export type HandoffRow = {
  id: string;
  conversationId: string;
  reason: string;
  note: string | null;
  status: HandoffStatus;
  createdAt: Date;
  resolvedAt: Date | null;
  /** The chat's state now, e.g. handed_off (with the owner) or browsing (assistant is back). */
  chatState: string;
  customerName: string | null;
  customerWaId: string;
  /** The last real message in the chat, for context. */
  lastMessage: string | null;
};

export type HandoffCursor = { resolvedAt: Date; id: string };
export type HandoffList = { handoffs: HandoffRow[]; next: HandoffCursor | null };

const PAGE = 30;
/** Open handoffs are shown all together: there should never be many. */
const OPEN_MAX = 200;

type Row = {
  id: string;
  conversation_id: string;
  reason: string;
  note: string | null;
  status: HandoffStatus;
  created_at: string | Date;
  resolved_at: string | Date | null;
  state: string;
  name: string | null;
  wa_id: string;
  body: string | null;
  transcript: string | null;
};

const toRow = (r: Row): HandoffRow => ({
  id: r.id,
  conversationId: r.conversation_id,
  reason: r.reason,
  note: r.note,
  status: r.status,
  createdAt: new Date(r.created_at),
  resolvedAt: r.resolved_at ? new Date(r.resolved_at) : null,
  chatState: r.state,
  customerName: r.name,
  customerWaId: r.wa_id,
  lastMessage: r.body || (r.transcript ? `[voice note] ${r.transcript}` : null),
});

export async function listHandoffs(
  tx: Tx,
  opts: { status: HandoffStatus; before?: HandoffCursor; pageSize?: number },
): Promise<HandoffList> {
  const open = opts.status === "open";
  const size = open ? OPEN_MAX : (opts.pageSize ?? PAGE);
  const cursor =
    opts.before && !open
      ? sql`and (h.resolved_at, h.id) < (${opts.before.resolvedAt.toISOString()}::timestamptz, ${opts.before.id}::uuid)`
      : sql``;

  const rows = await tx.execute<Row>(sql`
    select h.id, h.conversation_id, h.reason, h.note, h.status, h.created_at, h.resolved_at,
           c.state, cu.name, cu.wa_id, last.body, last.transcript
    from handoffs h
    join conversations c on c.id = h.conversation_id
    join customers cu on cu.id = c.customer_id
    left join lateral (
      select m.body, m.transcript
      from messages m
      where m.conversation_id = h.conversation_id and m.type <> 'notice'
      order by m.created_at desc, m.id desc
      limit 1
    ) last on true
    where h.status = ${opts.status}::handoff_status ${cursor}
    order by ${open ? sql`h.created_at asc, h.id asc` : sql`h.resolved_at desc, h.id desc`}
    limit ${size + 1}
  `);

  const page = [...rows].slice(0, size).map(toRow);
  const last = page.at(-1);
  return {
    handoffs: page,
    next:
      !open && rows.length > size && last?.resolvedAt
        ? { resolvedAt: last.resolvedAt, id: last.id }
        : null,
  };
}

export async function countHandoffs(tx: Tx): Promise<Record<HandoffStatus, number>> {
  const rows = await tx.execute<{ status: HandoffStatus; n: string }>(
    sql`select status, count(*) as n from handoffs group by status`,
  );
  const by = new Map([...rows].map((r) => [r.status, Number(r.n)]));
  return { open: by.get("open") ?? 0, resolved: by.get("resolved") ?? 0 };
}

export type ResolveResult = { ok: true } | { ok: false; reason: "not_found" | "already_resolved" };

/**
 * Closes a handoff, in one of two ways:
 *  - `returnToAssistant`: the assistant takes the chat back and answers the customer again
 *    (this also closes any other open handoff on the same chat).
 *  - otherwise: the handoff is marked handled but the chat stays with the owner, so the
 *    assistant remains quiet until the owner returns it from the Chats screen.
 * If someone already closed it, nothing happens and the caller is told, so two people clicking
 * together cannot undo each other.
 */
export async function resolveHandoff(
  tx: Tx,
  handoffId: string,
  opts: { returnToAssistant: boolean },
): Promise<ResolveResult> {
  const [h] = await tx
    .select({ conversationId: handoffs.conversationId, status: handoffs.status })
    .from(handoffs)
    .where(eq(handoffs.id, handoffId))
    .for("update");
  if (!h) return { ok: false, reason: "not_found" };
  if (h.status === "resolved") return { ok: false, reason: "already_resolved" };

  if (opts.returnToAssistant) await resumeConversation(tx, h.conversationId);

  // Covers the "keep the chat" case, and a chat that was somehow no longer handed off.
  await tx
    .update(handoffs)
    .set({ status: "resolved", resolvedAt: sql`now()` })
    .where(and(eq(handoffs.id, handoffId), eq(handoffs.status, "open")));
  return { ok: true };
}
