import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";
import { conversations, customers, handoffs, messages } from "./schema.ts";
import { handOffConversation } from "./handoff.ts";
import { queueOutboundMessage } from "./outbound.ts";

/**
 * The owner's view of conversations: list them, read one, take it over from the assistant and
 * reply by hand. Everything runs inside withTenant, so a business only sees its own chats.
 */

export type ChatFilter = "all" | "waiting" | "with_owner";

export type ChatSummary = {
  conversationId: string;
  customerName: string | null;
  customerWaId: string;
  state: string;
  /** The last real message (automatic "we will reply soon" notices are skipped). */
  lastMessage: string | null;
  lastDirection: "inbound" | "outbound";
  lastSentBy: string | null;
  lastAt: Date;
  /** True when the customer spoke last and has not been answered. */
  waiting: boolean;
};

export type ChatCursor = { lastAt: Date; id: string };
export type ChatList = { chats: ChatSummary[]; next: ChatCursor | null };

const PAGE = 30;

// The most recent real message of each conversation, by lateral join.
const LAST = sql`join lateral (
  select m.direction, m.type, m.body, m.transcript, m.sent_by, m.created_at
  from messages m
  where m.conversation_id = c.id and m.type <> 'notice'
  order by m.created_at desc, m.id desc
  limit 1
) last on true`;

type Row = {
  conversation_id: string;
  state: string;
  name: string | null;
  wa_id: string;
  direction: "inbound" | "outbound";
  body: string | null;
  transcript: string | null;
  sent_by: string | null;
  last_at: string | Date;
};

const filterSql = (filter: ChatFilter) =>
  filter === "waiting"
    ? sql`and last.direction = 'inbound'`
    : filter === "with_owner"
      ? sql`and c.state = 'handed_off'`
      : sql``;

export async function listChats(
  tx: Tx,
  opts: { filter: ChatFilter; before?: ChatCursor; pageSize?: number },
): Promise<ChatList> {
  const size = opts.pageSize ?? PAGE;
  const cursor = opts.before
    ? sql`and (last.created_at, c.id) < (${opts.before.lastAt.toISOString()}::timestamptz, ${opts.before.id}::uuid)`
    : sql``;

  const rows = await tx.execute<Row>(sql`
    select c.id as conversation_id, c.state, cu.name, cu.wa_id,
           last.direction, last.body, last.transcript, last.sent_by, last.created_at as last_at
    from conversations c
    join customers cu on cu.id = c.customer_id
    ${LAST}
    where true ${filterSql(opts.filter)} ${cursor}
    order by last.created_at desc, c.id desc
    limit ${size + 1}
  `);

  const page = [...rows].slice(0, size);
  const lastRow = page.at(-1);
  return {
    chats: page.map((r) => ({
      conversationId: r.conversation_id,
      customerName: r.name,
      customerWaId: r.wa_id,
      state: r.state,
      lastMessage: r.body || (r.transcript ? `[voice note] ${r.transcript}` : null),
      lastDirection: r.direction,
      lastSentBy: r.sent_by,
      lastAt: new Date(r.last_at),
      waiting: r.direction === "inbound",
    })),
    next:
      rows.length > size && lastRow
        ? { lastAt: new Date(lastRow.last_at), id: lastRow.conversation_id }
        : null,
  };
}

/** How many chats each tab holds, for the tab labels. */
export async function countChats(tx: Tx): Promise<Record<ChatFilter, number>> {
  const [row] = await tx.execute<{ all: string; waiting: string; with_owner: string }>(sql`
    select count(*) as "all",
           count(*) filter (where last.direction = 'inbound') as waiting,
           count(*) filter (where c.state = 'handed_off') as with_owner
    from conversations c
    ${LAST}
  `);
  return {
    all: Number(row?.all ?? 0),
    waiting: Number(row?.waiting ?? 0),
    with_owner: Number(row?.with_owner ?? 0),
  };
}

export type ChatMessage = {
  id: string;
  direction: "inbound" | "outbound";
  type: string;
  body: string | null;
  transcript: string | null;
  status: string;
  /** Why sending failed, for outbound messages. */
  error: string | null;
  sentBy: string | null;
  createdAt: Date;
};

export type Chat = {
  conversationId: string;
  customerName: string | null;
  customerWaId: string;
  state: string;
  lastInboundAt: Date | null;
  /** The open handoff, if the assistant or a person flagged this chat. */
  openHandoff: { reason: string; note: string | null; createdAt: Date } | null;
  messages: ChatMessage[];
  /** True when older messages exist beyond the ones returned. */
  truncated: boolean;
};

export const TRANSCRIPT_LIMIT = 200;

/** One conversation with its transcript, oldest message first. Null if it does not exist. */
export async function getChat(
  tx: Tx,
  conversationId: string,
  limit = TRANSCRIPT_LIMIT,
): Promise<Chat | null> {
  const [conv] = await tx
    .select({
      conversationId: conversations.id,
      state: conversations.state,
      lastInboundAt: conversations.lastInboundAt,
      customerName: customers.name,
      customerWaId: customers.waId,
    })
    .from(conversations)
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .where(eq(conversations.id, conversationId));
  if (!conv) return null;

  const recent = await tx
    .select({
      id: messages.id,
      direction: messages.direction,
      type: messages.type,
      body: messages.body,
      transcript: messages.transcript,
      status: messages.status,
      error: messages.error,
      sentBy: messages.sentBy,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit + 1);

  const [handoff] = await tx
    .select({ reason: handoffs.reason, note: handoffs.note, createdAt: handoffs.createdAt })
    .from(handoffs)
    .where(and(eq(handoffs.conversationId, conversationId), eq(handoffs.status, "open")))
    .orderBy(asc(handoffs.createdAt))
    .limit(1);

  const kept = recent.slice(0, limit).reverse();
  return {
    ...conv,
    openHandoff: handoff ?? null,
    messages: kept,
    truncated: recent.length > limit,
  };
}

export type TakeOver = { ok: true; alreadyWithOwner: boolean } | { ok: false; reason: "not_found" };

/**
 * The owner takes a chat from the assistant. From then on the assistant stays silent in this
 * chat (as it does after any handoff) until the owner returns it. Safe to repeat.
 */
export async function takeOverChat(
  tx: Tx,
  conversationId: string,
  staffEmail: string,
): Promise<TakeOver> {
  const [exists] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  if (!exists) return { ok: false, reason: "not_found" };
  const { alreadyHandedOff } = await handOffConversation(
    tx,
    conversationId,
    "other",
    `Taken over by ${staffEmail}`,
  );
  return { ok: true, alreadyWithOwner: alreadyHandedOff };
}

export const MAX_OWNER_REPLY_CHARS = 1000;

export type OwnerReply =
  | { ok: true; messageId: string }
  | {
      ok: false;
      reason: "not_found" | "not_taken_over" | "empty" | "too_long" | "window_closed";
    };

/**
 * Queues a message the owner typed. Three rules keep it safe:
 *  - the owner must have taken the chat over, so the assistant and a person never both answer,
 *  - WhatsApp only lets a business send free-form messages within 24 hours of the customer's
 *    last message (`withinWindow` decides), after that only approved templates are allowed,
 *  - the text must be present and a sensible length.
 * The caller starts the send job after this transaction commits.
 */
export async function sendOwnerReply(
  tx: Tx,
  input: {
    clientId: string;
    conversationId: string;
    text: string;
    withinWindow: (lastInboundAt: Date | null) => boolean;
  },
): Promise<OwnerReply> {
  const [conv] = await tx
    .select({ state: conversations.state, lastInboundAt: conversations.lastInboundAt })
    .from(conversations)
    .where(eq(conversations.id, input.conversationId))
    .for("update");
  if (!conv) return { ok: false, reason: "not_found" };
  if (conv.state !== "handed_off") return { ok: false, reason: "not_taken_over" };

  const text = input.text.trim();
  if (!text) return { ok: false, reason: "empty" };
  if (text.length > MAX_OWNER_REPLY_CHARS) return { ok: false, reason: "too_long" };
  if (!input.withinWindow(conv.lastInboundAt)) return { ok: false, reason: "window_closed" };

  const messageId = await queueOutboundMessage(tx, {
    clientId: input.clientId,
    conversationId: input.conversationId,
    body: text,
    sentBy: "owner",
  });
  return { ok: true, messageId };
}
