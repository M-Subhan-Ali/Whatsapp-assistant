import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, ownerNotifications } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import {
  dailySummaryRef,
  listDueOwnerNotifications,
  lockOwnerNotification,
  markNotificationSkipped,
  queueDueDailySummaries,
  queueOwnerNotification,
} from "./owner-notifications.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const REF = "00000000-0000-4000-8000-0000000000a1";
let a: string;
let b: string;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "NotifA", slug: `notif-a-${run}`, businessType: "test" },
      { name: "NotifB", slug: `notif-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
});

after(async () => {
  for (const id of [a, b]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

const rowsFor = (clientId: string) =>
  withTenant(db, clientId, (tx) => tx.select().from(ownerNotifications));

test("queueing the same thing twice leaves one pending alert", async () => {
  const queue = () =>
    withTenant(db, a, (tx) =>
      queueOwnerNotification(tx, { clientId: a, kind: "handoff", refId: REF }),
    );
  await queue();
  await queue();
  const rows = await rowsFor(a);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, "pending");
  assert.equal(rows[0]!.attempts, 0);
});

test("one business cannot see or touch another's alerts", async () => {
  assert.equal((await rowsFor(b)).length, 0);
  const [mine] = await rowsFor(a);
  const stolen = await withTenant(db, b, (tx) => lockOwnerNotification(tx, mine!.id));
  assert.equal(stolen, null);
});

test("only pending alerts that are due are listed, oldest first", async () => {
  const now = new Date();
  const due = await listDueOwnerNotifications(db, { now, limit: 1000 });
  assert.ok(due.some((d) => d.clientId === a));

  const before = new Date(now.getTime() - 3_600_000);
  assert.ok(
    !(await listDueOwnerNotifications(db, { now: before, limit: 1000 })).some(
      (d) => d.clientId === a,
    ),
  );

  const [mine] = await rowsFor(a);
  await withTenant(db, a, (tx) => markNotificationSkipped(tx, mine!.id, "alerts_off"));
  assert.ok(
    !(await listDueOwnerNotifications(db, { now, limit: 1000 })).some((d) => d.clientId === a),
  );
});

test("an alert is locked for one sender at a time", async () => {
  const other = "00000000-0000-4000-8000-0000000000a2";
  await withTenant(db, a, (tx) =>
    queueOwnerNotification(tx, { clientId: a, kind: "new_order", refId: other }),
  );
  const [row] = (await rowsFor(a)).filter((r) => r.refId === other);

  await withTenant(db, a, async (tx) => {
    assert.ok(await lockOwnerNotification(tx, row!.id));
    // A second worker, in its own transaction, is told it is taken instead of waiting.
    const second = await withTenant(db, a, (tx2) => lockOwnerNotification(tx2, row!.id));
    assert.equal(second, null);
  });
});

// ---------------------------------------------------------------- daily summary

test("the summary reference is stable and differs by business and by day", () => {
  const one = dailySummaryRef(a, "2026-12-10");
  assert.equal(one, dailySummaryRef(a, "2026-12-10"));
  assert.notEqual(one, dailySummaryRef(a, "2026-12-11"));
  assert.notEqual(one, dailySummaryRef(b, "2026-12-10"));
  assert.match(one, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("a summary is queued once per local day, after 9 pm, only for businesses that want it", async () => {
  const make = async (name: string, timezone: string, dailySummary: boolean, status = "active") => {
    const [row] = await db
      .insert(clients)
      .values({
        name,
        slug: `${name}-${run}`,
        businessType: "test",
        timezone,
        status: status as "active" | "paused",
        settings: { alerts: { dailySummary } },
      })
      .returning({ id: clients.id });
    return row!.id;
  };
  const karachi = await make("sum-pk", "Asia/Karachi", true);
  const off = await make("sum-off", "Asia/Karachi", false);
  const paused = await make("sum-paused", "Asia/Karachi", true, "paused");
  const newYork = await make("sum-ny", "America/New_York", true);
  const summaries = async (id: string) =>
    (await withTenant(db, id, (tx) => tx.select().from(ownerNotifications))).filter(
      (r) => r.kind === "daily_summary",
    );

  try {
    // 8:30 pm in Karachi: too early.
    await queueDueDailySummaries(db, { now: new Date("2026-12-10T15:30:00Z") });
    assert.equal((await summaries(karachi)).length, 0);

    // 9:30 pm in Karachi (and 11:30 am in New York).
    await queueDueDailySummaries(db, { now: new Date("2026-12-10T16:30:00Z") });
    assert.equal((await summaries(karachi)).length, 1);
    assert.equal((await summaries(off)).length, 0, "switched off");
    assert.equal((await summaries(paused)).length, 0, "paused business");
    assert.equal((await summaries(newYork)).length, 0, "9 pm has not reached New York");

    // The same evening again, and later that night: still one.
    await queueDueDailySummaries(db, { now: new Date("2026-12-10T16:31:00Z") });
    await queueDueDailySummaries(db, { now: new Date("2026-12-10T18:50:00Z") });
    assert.equal((await summaries(karachi)).length, 1);

    // New York's 9 pm is 2:00 am UTC the next day; Karachi's next evening is its next summary.
    await queueDueDailySummaries(db, { now: new Date("2026-12-11T02:30:00Z") });
    assert.equal((await summaries(newYork)).length, 1);
    await queueDueDailySummaries(db, { now: new Date("2026-12-11T16:30:00Z") });
    assert.equal((await summaries(karachi)).length, 2);
  } finally {
    for (const id of [karachi, off, paused, newYork])
      await db.delete(clients).where(eq(clients.id, id));
  }
});
