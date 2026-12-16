import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { createDb } from "./client.ts";
import { alerts, clients } from "./schema.ts";
import { withTenant } from "./tenant.ts";
import { ALERT_DEDUPE_MINUTES, listOpenAlerts, raiseAlert } from "./alerts.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let a: string;
let b: string;
const t0 = new Date("2026-12-09T10:00:00Z");
const minutes = (n: number) => new Date(t0.getTime() + n * 60_000);

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "AlertA", slug: `alert-a-${run}`, businessType: "test" },
      { name: "AlertB", slug: `alert-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, a));
  await db.delete(clients).where(eq(clients.id, b));
  await sql.end();
});

const raise = (clientId: string, kind: "ai_down" | "cost_ceiling", now: Date) =>
  withTenant(db, clientId, (tx) => raiseAlert(tx, { clientId, kind, message: `msg ${kind}`, now }));

test("the first alert is created", async () => {
  const res = await raise(a, "ai_down", t0);
  assert.equal(res.created, true);
});

test("the same alert inside the window is not repeated", async () => {
  const again = await raise(a, "ai_down", minutes(ALERT_DEDUPE_MINUTES - 1));
  assert.equal(again.created, false);
  const rows = await db.select().from(alerts).where(eq(alerts.clientId, a));
  assert.equal(rows.length, 1);
});

test("after the window it alerts again", async () => {
  const later = await raise(a, "ai_down", minutes(ALERT_DEDUPE_MINUTES + 1));
  assert.equal(later.created, true);
});

test("a different kind of alert is separate", async () => {
  const other = await raise(a, "cost_ceiling", minutes(1));
  assert.equal(other.created, true);
});

test("another client's alerts are independent and invisible", async () => {
  const res = await raise(b, "ai_down", t0);
  assert.equal(res.created, true);
  const seenByB = await withTenant(db, b, (tx) => listOpenAlerts(tx));
  assert.equal(seenByB.length, 1);
  const seenByA = await withTenant(db, a, (tx) => listOpenAlerts(tx));
  assert.ok(seenByA.length >= 3);
  assert.ok(seenByA.every((x) => x.clientId === a));
});

test("a client cannot write an alert for another client", async () => {
  await assert.rejects(
    withTenant(db, a, (tx) =>
      tx.insert(alerts).values({ clientId: b, kind: "ai_down", message: "sneaky" }),
    ),
  );
});
