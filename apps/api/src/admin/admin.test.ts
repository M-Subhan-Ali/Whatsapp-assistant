import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, sql as dsql } from "drizzle-orm";
import { hashPassword } from "@app/core";
import {
  alerts,
  clients,
  conversations,
  createDb,
  createStaffUser,
  customers,
  messages,
  orders,
  phoneNumbers,
  usageEvents,
} from "@app/db";
import { createApp } from "../app.ts";
import { createAdminAccount } from "./accounts.ts";
import { addMonths, parseMonth } from "./routes.ts";
import { healthFlags, usd } from "./screens.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const now = new Date("2026-12-10T12:00:00Z");
const PASSWORD = "a-long-good-password";
const SAME_SITE = { host: "localhost", origin: "http://localhost" };
const TOKEN = "stored-whatsapp-token-nobody-should-see";
const SECRET_BODY = "my-private-order-details-and-address";
const SECRET_CUSTOMER = "Customer Whose Name Is Private";

const app = createApp({
  owner: { db, secureCookies: false },
  admin: { db, secureCookies: false, now: () => now },
  verifyToken: "t",
  appSecret: "s",
  ingest: async () => {},
  ingestStatuses: async () => {},
  resolveTenant: async () => null,
});

let busy: string;
let quiet: string;
const adminEmail = `root-${run}@platform.example`;
const ownerEmail = `owner-${run}@example.com`;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      {
        name: `AdminBusy ${run}`,
        slug: `adm-busy-${run}`,
        businessType: "restaurant",
        dailyCostCeilingMinor: 50000,
        currency: "PKR",
      },
      {
        name: `<script>steal()</script> ${run}`,
        slug: `adm-quiet-${run}`,
        businessType: "salon",
        status: "paused",
      },
    ])
    .returning({ id: clients.id });
  busy = rows[0]!.id;
  quiet = rows[1]!.id;

  const [phone] = await db
    .insert(phoneNumbers)
    .values({
      clientId: busy,
      waPhoneNumberId: `wa-admt-${run}`,
      displayNumber: "+920000000801",
      accessTokenEncrypted: TOKEN,
    })
    .returning({ id: phoneNumbers.id });
  const [cust] = await db
    .insert(customers)
    .values({ clientId: busy, waId: `92311${run.slice(0, 5)}`.slice(0, 15), name: SECRET_CUSTOMER })
    .returning({ id: customers.id });
  const [conv] = await db
    .insert(conversations)
    .values({ clientId: busy, customerId: cust!.id, phoneNumberId: phone!.id })
    .returning({ id: conversations.id });
  await db.insert(messages).values([
    {
      clientId: busy,
      conversationId: conv!.id,
      direction: "inbound",
      type: "text",
      body: SECRET_BODY,
      waMessageId: `wamid.admt.${run}.1`,
      status: "received",
    },
    {
      clientId: busy,
      conversationId: conv!.id,
      direction: "outbound",
      type: "text",
      body: SECRET_BODY,
      waMessageId: `wamid.admt.${run}.2`,
      status: "failed",
    },
  ]);
  await db.insert(orders).values({
    clientId: busy,
    customerId: cust!.id,
    conversationId: conv!.id,
    totalMinor: 12345600,
    currency: "PKR",
  });
  await db.insert(alerts).values({ clientId: busy, kind: "ai_down", message: "AI was down" });

  const ev = (
    kind: "llm_input_tokens" | "llm_output_tokens" | "speech_seconds" | "wa_message",
    quantity: number,
    costMicros: number | null,
    at: string,
    waId?: string,
  ) =>
    db.insert(usageEvents).values({
      clientId: busy,
      kind,
      quantity,
      costMicros,
      createdAt: new Date(at),
      metadata: waId ? { waMessageId: waId } : {},
    });
  await ev("llm_input_tokens", 1000, 3000, "2026-11-20T10:00:00Z");
  await ev("llm_input_tokens", 2000, 6000, "2026-12-01T00:00:00Z");
  await ev("llm_output_tokens", 500, 7500, "2026-12-05T10:00:00Z");
  await ev("speech_seconds", 30, 4000, "2026-12-06T10:00:00Z");
  await ev("wa_message", 1, 1000, "2026-12-07T10:00:00Z", `a-${run}`);
  await ev("wa_message", 1, null, "2026-12-08T10:00:00Z", `b-${run}`);

  const created = await createAdminAccount(db, { email: adminEmail, password: PASSWORD });
  assert.ok(created.ok);
  await createStaffUser(db, {
    clientId: busy,
    email: ownerEmail,
    role: "owner",
    passwordHash: await hashPassword(PASSWORD),
  });
});

after(async () => {
  for (const id of [busy, quiet]) await db.delete(clients).where(eq(clients.id, id));
  await db.execute(dsql`delete from admin_users where email like ${`%${run}%`}`);
  await sql.end();
});

const form = (body: Record<string, string>) => new URLSearchParams(body).toString();
async function adminLogin(email = adminEmail, password = PASSWORD) {
  const res = await app.request("/admin/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: form({ email, password }),
  });
  const cookie = res.headers.get("set-cookie") ?? "";
  return { res, token: /admin_session=([^;]+)/.exec(cookie)?.[1] ?? "", cookie };
}
const get = async (path: string, token: string, cookieName = "admin_session") => {
  const res = await app.request(path, { headers: { cookie: `${cookieName}=${token}` } });
  return { status: res.status, text: await res.text(), headers: res.headers };
};

// ---------------------------------------------------------------- getting in

test("every admin screen needs an admin login", async () => {
  for (const path of ["/admin", "/admin/usage", "/admin/health"]) {
    const res = await app.request(path);
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get("location"), "/admin/login", path);
  }
  assert.equal((await app.request("/admin/login")).status, 200);
});

test("a right password starts a session in a cookie that only the admin site receives", async () => {
  const { res, token, cookie } = await adminLogin();
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/admin");
  assert.ok(token.length > 20);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Path=\/admin/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.equal((await get("/admin", token)).status, 200);
});

test("a wrong password and an unknown email are indistinguishable", async () => {
  const wrong = await adminLogin(adminEmail, "not-the-password");
  const unknown = await adminLogin(`nobody-${run}@platform.example`, "not-the-password");
  assert.equal(wrong.res.status, 401);
  assert.equal(unknown.res.status, 401);
  // The form puts back the email that was typed; apart from that the two pages are identical.
  const page = async (r: Response) => (await r.text()).replace(/value="[^"]*"/, "value=");
  assert.equal(await page(wrong.res), await page(unknown.res));
});

test("five wrong passwords lock the account, even against the right one", async () => {
  const email = `lock-${run}@platform.example`;
  assert.ok((await createAdminAccount(db, { email, password: PASSWORD })).ok);
  for (let i = 0; i < 4; i++) assert.equal((await adminLogin(email, `wrong-${i}`)).res.status, 401);
  assert.equal((await adminLogin(email, "wrong-4")).res.status, 429);
  assert.equal((await adminLogin(email, PASSWORD)).res.status, 429);
});

test("logging out ends the session", async () => {
  const { token } = await adminLogin();
  assert.equal((await get("/admin/health", token)).status, 200);
  const out = await app.request("/admin/logout", {
    method: "POST",
    headers: { cookie: `admin_session=${token}`, ...SAME_SITE },
  });
  assert.equal(out.status, 303);
  assert.equal((await get("/admin/health", token)).status, 302);
});

test("a form on another website cannot log anyone out or in", async () => {
  const res = await app.request("/admin/logout", {
    method: "POST",
    headers: { host: "localhost", origin: "https://evil.example" },
  });
  assert.equal(res.status, 403);
});

// ---------------------------------------------------------------- admins and businesses stay apart

test("a business owner's login does not work on the admin site", async () => {
  const { res } = await adminLogin(ownerEmail, PASSWORD);
  assert.equal(res.status, 401);
});

test("a business session cannot open the admin site, nor an admin session the dashboard", async () => {
  const ownerLogin = await app.request("/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: form({ email: ownerEmail, password: PASSWORD }),
  });
  const ownerToken = /session=([^;]+)/.exec(ownerLogin.headers.get("set-cookie") ?? "")?.[1] ?? "";
  assert.ok(ownerToken);
  // The owner's cookie, however it is named, does not open the admin site.
  assert.equal((await get("/admin", ownerToken, "session")).status, 302);
  assert.equal((await get("/admin", ownerToken, "admin_session")).status, 302);

  const { token } = await adminLogin();
  assert.equal((await get("/owner", token, "session")).status, 302);
  assert.equal((await get("/owner", token, "admin_session")).status, 302);
});

test("a password reset or account creation is not possible from the website", async () => {
  for (const path of ["/admin/signup", "/admin/register", "/admin/users", "/admin/accounts"]) {
    assert.equal((await app.request(path)).status, 404, path);
    assert.equal(
      (await app.request(path, { method: "POST", headers: SAME_SITE, body: "email=x" })).status,
      404,
      path,
    );
  }
});

// ---------------------------------------------------------------- the screens

test("the Clients screen lists every business and how it is set up", async () => {
  const { token } = await adminLogin();
  const { status, text } = await get("/admin", token);
  assert.equal(status, 200);
  assert.ok(text.includes(`AdminBusy ${run}`));
  assert.ok(text.includes(`adm-busy-${run}`));
  assert.match(text, /\$500\.00/); // the daily AI limit: 50000 US cents
  assert.ok(text.includes("Paused"));
  assert.ok(text.includes("No number"), "the paused business has no WhatsApp number");
});

test("the Usage screen adds up the month, and says what has no price", async () => {
  const { token } = await adminLogin();
  const { text } = await get("/admin/usage", token);
  assert.ok(text.includes("December 2026"));
  assert.ok(text.includes("2,000 / 500"), "AI tokens in and out");
  assert.match(text, /\$0\.0175/); // 6000 + 7500 + 4000 millionths of a dollar
  assert.match(text, /\$0\.0010/); // the one priced WhatsApp message
  assert.ok(text.includes("1 with no price"));
  assert.match(text, /billable WhatsApp message\s+has no price yet/);
  assert.ok(text.includes("WHATSAPP_RATES_USD"));
});

test("other months are one click away, and nonsense falls back to this month", async () => {
  const { token } = await adminLogin();
  const november = await get("/admin/usage?month=2026-11", token);
  assert.ok(november.text.includes("November 2026"));
  assert.ok(november.text.includes("1,000 / 0"));
  assert.match(november.text, /href="\/admin\/usage\?month=2026-10"/);
  assert.match(november.text, /href="\/admin\/usage\?month=2026-12"/);
  for (const bad of ["banana", "2026-13", "2026-00", "1999-01", "'; drop table usage_events;--"]) {
    const res = await get(`/admin/usage?month=${encodeURIComponent(bad)}`, token);
    assert.equal(res.status, 200, bad);
    assert.ok(res.text.includes("December 2026"), bad);
  }
  const empty = await get("/admin/usage?month=2030-01", token);
  assert.ok(empty.text.includes("January 2030"));
  assert.ok(!empty.text.includes("have no price yet"));
});

test("the Health screen flags the problems it can see, without any content", async () => {
  const { token } = await adminLogin();
  const { text } = await get("/admin/health", token);
  assert.ok(text.includes(`AdminBusy ${run}`));
  assert.ok(text.includes("1 open alert"));
  assert.ok(text.includes("1 message failed to send"));
  assert.ok(text.includes("Paused"));
  assert.match(text, /\d+ businesses? needs? attention/);
});

test("no admin screen ever shows a customer, an order, a message or a stored token", async () => {
  const { token } = await adminLogin();
  for (const path of ["/admin", "/admin/usage", "/admin/usage?month=2026-11", "/admin/health"]) {
    const { text } = await get(path, token);
    for (const secret of [
      SECRET_BODY,
      SECRET_CUSTOMER,
      TOKEN,
      "123,456",
      "12345600",
      "+9200000008",
    ]) {
      assert.ok(!text.includes(secret), `${path} leaks ${secret}`);
    }
  }
});

test("a business name cannot inject markup into an admin page", async () => {
  const { token } = await adminLogin();
  for (const path of ["/admin", "/admin/usage", "/admin/health"]) {
    const { text } = await get(path, token);
    assert.ok(!text.includes("<script>steal()"), path);
    assert.ok(text.includes("&lt;script&gt;steal()"), path);
  }
});

test("admin pages have no script and are never cached or framed", async () => {
  const { token } = await adminLogin();
  const { text, headers } = await get("/admin", token);
  assert.ok(!/<script/i.test(text));
  assert.equal(headers.get("cache-control"), "no-store");
  assert.equal(headers.get("x-frame-options"), "DENY");
  assert.match(headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});

// ---------------------------------------------------------------- making an admin

test("an admin account needs a real email and a strong password, and an email is used once", async () => {
  assert.equal((await createAdminAccount(db, { email: "nope", password: PASSWORD })).ok, false);
  const weak = await createAdminAccount(db, {
    email: `weak-${run}@platform.example`,
    password: "short",
  });
  assert.ok(!weak.ok && weak.reason === "weak_password");
  const taken = await createAdminAccount(db, {
    email: adminEmail.toUpperCase(),
    password: PASSWORD,
  });
  assert.ok(!taken.ok && taken.reason === "email_taken");
});

// ---------------------------------------------------------------- the small rules

test("money from millionths of a dollar reads sensibly", () => {
  assert.equal(usd(0), "$0.0000");
  assert.equal(usd(17500), "$0.0175");
  assert.equal(usd(999_900), "$0.9999");
  assert.equal(usd(999_999), "$1.00");
  assert.equal(usd(1_000_000), "$1.00");
  assert.equal(usd(12_345_678), "$12.35");
});

test("months move across a year and bad ones are refused", () => {
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2026-01", -1), "2025-12");
  assert.equal(parseMonth("2026-11", now), "2026-11");
  assert.equal(parseMonth(undefined, now), "2026-12");
  assert.equal(parseMonth("2026-1", now), "2026-12");
});

test("a business needs attention for the reasons an admin can act on", () => {
  const base = {
    clientId: "x",
    name: "x",
    slug: "x",
    status: "active" as const,
    lastUsageAt: now,
    lastInboundAt: new Date(now.getTime() - 3_600_000),
    openAlerts: 0,
    failedOwnerAlerts24h: 0,
    failedMessages24h: 0,
    inbound24h: 5,
    outbound24h: 5,
    aiSpend24hMicros: 0,
    aiSpendTodayMicros: 0,
    dailyCeilingMicros: null as number | null,
  };
  assert.deepEqual(healthFlags(base, now), []);
  assert.deepEqual(healthFlags({ ...base, status: "paused" }, now), ["Paused"]);
  assert.deepEqual(healthFlags({ ...base, openAlerts: 2 }, now), ["2 open alerts"]);
  assert.deepEqual(healthFlags({ ...base, failedMessages24h: 1 }, now), [
    "1 message failed to send",
  ]);
  assert.deepEqual(healthFlags({ ...base, failedOwnerAlerts24h: 3 }, now), [
    "3 owner alerts failed",
  ]);
  assert.deepEqual(healthFlags({ ...base, lastInboundAt: null }, now), ["No customer message yet"]);
  assert.deepEqual(
    healthFlags({ ...base, lastInboundAt: new Date(now.getTime() - 8 * 86_400_000) }, now),
    ["Quiet for over 7 days"],
  );
  // A paused business is not also "quiet": it is paused on purpose.
  assert.deepEqual(healthFlags({ ...base, status: "paused", lastInboundAt: null }, now), [
    "Paused",
  ]);
});

test("a business nearing or at its daily AI limit is flagged, one with no limit never is", () => {
  const base = {
    clientId: "x",
    name: "x",
    slug: "x",
    status: "active" as const,
    lastUsageAt: now,
    lastInboundAt: new Date(now.getTime() - 3_600_000),
    openAlerts: 0,
    failedOwnerAlerts24h: 0,
    failedMessages24h: 0,
    inbound24h: 5,
    outbound24h: 5,
    aiSpend24hMicros: 0,
  };
  const limit = 5_000_000; // $5.00
  const flags = (spent: number, ceiling: number | null) =>
    healthFlags({ ...base, aiSpendTodayMicros: spent, dailyCeilingMicros: ceiling }, now);

  assert.deepEqual(flags(3_900_000, limit), []); // 78%
  assert.deepEqual(flags(4_000_000, limit), ["Used 80% of its daily AI limit"]);
  assert.deepEqual(flags(4_900_000, limit), ["Used 98% of its daily AI limit"]);
  assert.deepEqual(flags(5_000_000, limit), [
    "Daily AI limit reached: replies are paused until midnight",
  ]);
  assert.deepEqual(flags(9_000_000, limit), [
    "Daily AI limit reached: replies are paused until midnight",
  ]);
  assert.deepEqual(flags(50_000_000, null), []);
  assert.deepEqual(flags(50_000_000, 0), []);
});

// ---------------------------------------------------------------- limit and onboarding screens

test("the Clients screen shows the daily AI limit in dollars, whatever currency the business uses", async () => {
  const { token } = await adminLogin();
  const { text } = await get("/admin", token);
  // 50000 US cents is $500.00, even though this business's own currency is rupees.
  assert.ok(text.includes("$500.00"));
  assert.ok(!text.includes("Rs 500"));
});

test("the Health screen shows today's AI spend against the limit", async () => {
  const { token } = await adminLogin();
  const { text } = await get("/admin/health", token);
  assert.ok(text.includes("AI spend today / daily limit"));
  assert.ok(text.includes("$500.00"), "the limit");
  assert.ok(text.includes("no limit"), "the business with no limit set");
});

test("the Onboarding screen shows how far each business is from going live, and what is left", async () => {
  const { token } = await adminLogin();
  const { status, text } = await get("/admin/onboarding", token);
  assert.equal(status, 200);
  assert.ok(text.includes(`AdminBusy ${run}`));
  // AdminBusy has a number with a token, a customer message and an alert-less setup: some steps done.
  assert.match(text, /\d of 8/);
  assert.ok(text.includes("Owner can log in"), "the owner login step is still to do or done");
  assert.ok(text.includes("Opening hours set"));
  assert.ok(text.includes("docs/onboarding-checklist.md"));
  // The paused business with nothing set up lists everything required.
  assert.ok(text.includes("WhatsApp number connected"));
});

test("onboarding says nothing about what a business entered, only whether it did", async () => {
  const { token } = await adminLogin();
  const { text } = await get("/admin/onboarding", token);
  for (const secret of [SECRET_BODY, SECRET_CUSTOMER, TOKEN, "12345600"]) {
    assert.ok(!text.includes(secret), secret);
  }
});

test("the Onboarding screen needs an admin login like the others", async () => {
  const res = await app.request("/admin/onboarding");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/admin/login");
});
