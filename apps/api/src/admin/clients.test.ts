import { after, test } from "node:test";
import assert from "node:assert/strict";
import { eq, like } from "drizzle-orm";
import { clients, createDb } from "@app/db";
import { createBusiness, isTimeZone, parseDailyLimitUsd, setDailyLimit } from "./clients.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const slug = (name: string) => `${name}-${run}`;

after(async () => {
  await db.delete(clients).where(like(clients.slug, `%-${run}`));
  await sql.end();
});

const row = async (s: string) => (await db.select().from(clients).where(eq(clients.slug, s)))[0];

test("a business is created with sensible defaults", async () => {
  const res = await createBusiness(db, {
    name: "Biryani House",
    slug: slug("biryani"),
    businessType: "restaurant",
  });
  assert.ok(res.ok);
  const made = (await row(slug("biryani")))!;
  assert.deepEqual(
    [
      made.name,
      made.businessType,
      made.timezone,
      made.defaultLanguage,
      made.status,
      made.dailyCostCeilingMinor,
    ],
    ["Biryani House", "restaurant", "Asia/Karachi", "ur", "active", null],
  );
});

test("a business can be created with its own timezone, language and daily limit", async () => {
  const res = await createBusiness(db, {
    name: "Glow Salon",
    slug: slug("glow"),
    businessType: "salon",
    timezone: "Asia/Dubai",
    defaultLanguage: "en",
    dailyLimitUsd: "2.50",
  });
  assert.ok(res.ok);
  const made = (await row(slug("glow")))!;
  assert.deepEqual(
    [made.timezone, made.defaultLanguage, made.dailyCostCeilingMinor],
    ["Asia/Dubai", "en", 250],
  );
});

test("a name, slug or timezone that is not right is refused with a reason", async () => {
  const bad = async (over: object) =>
    createBusiness(db, { name: "X Cafe", slug: slug("x"), businessType: "cafe", ...over });
  for (const [over, reason] of [
    [{ name: "  " }, "bad_name"],
    [{ name: "n".repeat(81) }, "bad_name"],
    [{ slug: "A B" }, "bad_slug"],
    [{ slug: "ab" }, "bad_slug"],
    [{ slug: "-leading" }, "bad_slug"],
    [{ slug: "has_underscore" }, "bad_slug"],
    [{ timezone: "Mars/Phobos" }, "bad_timezone"],
    [{ dailyLimitUsd: "five" }, "bad_limit"],
  ] as const) {
    const res = await bad(over);
    assert.ok(!res.ok && res.reason === reason, JSON.stringify(over));
  }
  assert.equal(await row(slug("x")), undefined, "nothing was created");
});

test("two businesses cannot share a slug, ignoring case", async () => {
  const again = await createBusiness(db, {
    name: "Another",
    slug: slug("biryani").toUpperCase(),
    businessType: "restaurant",
  });
  assert.ok(!again.ok && again.reason === "slug_taken");
});

test("a daily limit is read as dollars, or removed, and anything unclear is refused", () => {
  assert.deepEqual(parseDailyLimitUsd("5"), { ok: true, cents: 500 });
  assert.deepEqual(parseDailyLimitUsd("2.5"), { ok: true, cents: 250 });
  assert.deepEqual(parseDailyLimitUsd("2.50"), { ok: true, cents: 250 });
  assert.deepEqual(parseDailyLimitUsd("0.05"), { ok: true, cents: 5 });
  assert.deepEqual(parseDailyLimitUsd("none"), { ok: true, cents: null });
  assert.deepEqual(parseDailyLimitUsd(undefined), { ok: true, cents: null });
  for (const bad of ["-5", "0", "0.00", "1e3", "5 dollars", "$5", "2.555", "abc", "1000000"]) {
    assert.equal(parseDailyLimitUsd(bad).ok, false, bad);
  }
});

test("the daily limit of an existing business can be changed and removed", async () => {
  assert.deepEqual(await setDailyLimit(db, { slug: slug("biryani"), dailyLimitUsd: "7.25" }), {
    ok: true,
    cents: 725,
  });
  assert.equal((await row(slug("biryani")))!.dailyCostCeilingMinor, 725);
  assert.deepEqual(
    await setDailyLimit(db, { slug: slug("biryani").toUpperCase(), dailyLimitUsd: "none" }),
    {
      ok: true,
      cents: null,
    },
  );
  assert.equal((await row(slug("biryani")))!.dailyCostCeilingMinor, null);
});

test("a typo in the limit never removes it, and an unknown business is reported", async () => {
  await setDailyLimit(db, { slug: slug("glow"), dailyLimitUsd: "3" });
  const typo = await setDailyLimit(db, { slug: slug("glow"), dailyLimitUsd: "thre" });
  assert.ok(!typo.ok && typo.reason === "bad_limit");
  assert.equal((await row(slug("glow")))!.dailyCostCeilingMinor, 300, "unchanged");
  const missing = await setDailyLimit(db, { slug: `nobody-${run}`, dailyLimitUsd: "5" });
  assert.ok(!missing.ok && missing.reason === "no_such_business");
});

test("timezone names are checked", () => {
  assert.equal(isTimeZone("Asia/Karachi"), true);
  assert.equal(isTimeZone("America/New_York"), true);
  assert.equal(isTimeZone("UTC"), true);
  assert.equal(isTimeZone("Karachi"), false);
  assert.equal(isTimeZone(""), false);
});
