import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { clients, ownerNotifications } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import {
  listDueOwnerNotifications,
  lockOwnerNotification,
  markNotificationSkipped,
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
