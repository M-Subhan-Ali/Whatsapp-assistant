import { sql } from "drizzle-orm";
import type { Tx } from "./tenant.ts";

/**
 * How the assistant is doing, for the Results screen. Everything here runs inside withTenant,
 * so it only ever counts one business's own chats, orders and handoffs.
 *
 * A "day" is the business's own local day. "Last 7 days" is today and the six before it.
 */

export const RESULT_RANGES = [1, 7, 30] as const;
export type ResultRange = (typeof RESULT_RANGES)[number];

export type ReplyTimes = {
  /** Times a customer's message (the first of a burst) got a reply from this sender. */
  count: number;
  /** Half of those replies came faster than this. Null when there were none. */
  medianSeconds: number | null;
};

export type ResultsSummary = {
  days: ResultRange;
  /** When the period began (midnight of the first day, business time). */
  since: Date;
  /** Chats where the customer wrote at least once in the period. */
  chats: number;
  /** Of those, chats that were handed to a person in the period. */
  handedOffChats: number;
  /** Of those, chats that produced an order (not cancelled) in the period. */
  chatsWithOrder: number;
  /** Orders placed in the period that were not cancelled, and what they add up to. */
  orders: number;
  salesMinor: number;
  /** How quickly customers get a first reply. */
  assistantReply: ReplyTimes;
  personReply: ReplyTimes;
  /** Why chats were handed over, most common first. */
  handoffReasons: { reason: string; count: number }[];
};

export async function getResults(
  tx: Tx,
  opts: { timeZone: string; now: Date; days: ResultRange },
): Promise<ResultsSummary> {
  const now = opts.now.toISOString();
  const since = sql`((date_trunc('day', ${now}::timestamptz at time zone ${opts.timeZone}) - make_interval(days => ${opts.days - 1})) at time zone ${opts.timeZone})`;
  const until = sql`${now}::timestamptz`;

  const [period] = await tx.execute<{ since: string | Date }>(sql`select ${since} as since`);

  const [totals] = await tx.execute<{ chats: number; handed_off: number; ordered: number }>(sql`
    with chat as (
      select distinct conversation_id from messages
      where direction = 'inbound' and created_at >= ${since} and created_at <= ${until}
    ), handed as (
      select distinct conversation_id from handoffs
      where created_at >= ${since} and created_at <= ${until}
    ), ordered as (
      select distinct conversation_id from orders
      where conversation_id is not null and status <> 'cancelled'
        and created_at >= ${since} and created_at <= ${until}
    )
    select (select count(*) from chat)::int as chats,
           (select count(*) from chat where conversation_id in (select conversation_id from handed))::int as handed_off,
           (select count(*) from chat where conversation_id in (select conversation_id from ordered))::int as ordered
  `);

  const [sales] = await tx.execute<{ orders: number; sales: string }>(sql`
    select count(*)::int as orders, coalesce(sum(total_minor), 0)::text as sales
    from orders
    where status <> 'cancelled' and created_at >= ${since} and created_at <= ${until}
  `);

  const reasons = await tx.execute<{ reason: string; count: number }>(sql`
    select reason::text as reason, count(*)::int as count
    from handoffs
    where created_at >= ${since} and created_at <= ${until}
    group by reason order by count(*) desc, reason
  `);

  // A "burst" is one or more customer messages in a row. The wait that matters is from the first
  // message of a burst to the next real reply. A "we will reply soon" notice and a message that
  // failed to send are not replies, so they are left out before looking at who spoke last.
  const replies = await tx.execute<{ by: string; count: number; median: number | null }>(sql`
    with talk as (
      select id, conversation_id, direction, type, sent_by, created_at,
             lag(direction) over (partition by conversation_id order by created_at, id) as previous
      from messages
      where type <> 'notice' and status <> 'failed'
        and conversation_id in (
          select conversation_id from messages
          where direction = 'inbound' and created_at >= ${since} and created_at <= ${until}
        )
    ), burst as (
      select * from talk
      where direction = 'inbound' and (previous is null or previous = 'outbound')
        and created_at >= ${since} and created_at <= ${until}
    )
    select r.by, count(*)::int as count,
           percentile_cont(0.5) within group (order by extract(epoch from r.at - b.created_at))::float8 as median
    from burst b
    cross join lateral (
      select t.created_at as at, case when t.sent_by = 'owner' then 'person' else 'assistant' end as by
      from talk t
      where t.conversation_id = b.conversation_id and t.direction = 'outbound' and t.created_at > b.created_at
      order by t.created_at, t.id
      limit 1
    ) r
    group by r.by
  `);
  const replyTimes = (by: string): ReplyTimes => {
    const row = replies.find((r) => r.by === by);
    return { count: row?.count ?? 0, medianSeconds: row?.median ?? null };
  };

  return {
    days: opts.days,
    since: new Date(period!.since),
    chats: totals!.chats,
    handedOffChats: totals!.handed_off,
    chatsWithOrder: totals!.ordered,
    orders: sales!.orders,
    salesMinor: Number(sales!.sales),
    assistantReply: replyTimes("assistant"),
    personReply: replyTimes("person"),
    handoffReasons: reasons.map((r) => ({ reason: r.reason, count: r.count })),
  };
}
