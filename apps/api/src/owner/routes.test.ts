import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { hashPassword } from "@app/core";
import { clients, createDb, createStaffUser } from "@app/db";
import { Hono } from "hono";
import { createApp } from "../app.ts";
import { createStaffAccount } from "./accounts.ts";
import { requireCan, requireStaff, type OwnerEnv } from "./middleware.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
let clientId: string;
let clock = new Date("2026-12-09T10:00:00Z");

const PASSWORD = "a-long-good-password";
const OWNER = `owner-${run}@example.com`;
const STAFF = `staff-${run}@example.com`;
const LOCKME = `lockme-${run}@example.com`;

const build = (secureCookies = false) =>
  createApp({
    owner: { db, secureCookies, now: () => clock },
    verifyToken: "t",
    appSecret: "s",
    ingest: async () => {},
    ingestStatuses: async () => {},
    resolveTenant: async () => null,
  });
const app = build();

before(async () => {
  const [c] = await db
    .insert(clients)
    .values({ name: "Owner", slug: `owner-${run}`, businessType: "test" })
    .returning({ id: clients.id });
  clientId = c!.id;
  const passwordHash = await hashPassword(PASSWORD);
  for (const [email, role] of [
    [OWNER, "owner"],
    [STAFF, "staff"],
    [LOCKME, "staff"],
  ] as const) {
    await createStaffUser(db, { clientId, email, role, passwordHash });
  }
});

after(async () => {
  await db.delete(clients).where(eq(clients.id, clientId));
  await sql.end();
});

// ---------------------------------------------------------------- helpers

const SAME_SITE = { host: "localhost", origin: "http://localhost" };

function post(
  path: string,
  form: Record<string, string>,
  headers: Record<string, string> = SAME_SITE,
  a = app,
) {
  return a.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(form).toString(),
  });
}

const logIn = (email: string, password = PASSWORD, a = app) =>
  post("/owner/login", { email, password }, SAME_SITE, a);

/** The session token from a login response's Set-Cookie, or null. */
function tokenFrom(res: Response): string | null {
  return /(?:^|, )session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? null;
}

const get = (path: string, token?: string | null, a = app) =>
  a.request(path, { headers: token ? { cookie: `session=${token}` } : {} });

// ---------------------------------------------------------------- tests

test("the dashboard needs a login: others are sent to the login page", async () => {
  const res = await get("/owner");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/owner/login");
});

test("the login page has a form and the security headers", async () => {
  const res = await get("/owner/login");
  assert.equal(res.status, 200);
  const page = await res.text();
  assert.match(page, /<form method="post" action="\/owner\/login">/);
  assert.match(page, /name="password"/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
});

test("a wrong password and an unknown email get the same answer, and no cookie", async () => {
  const wrong = await logIn(OWNER, "not-the-password");
  const unknown = await logIn(`nobody-${run}@example.com`);
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.headers.get("set-cookie"), null);
  assert.equal(unknown.headers.get("set-cookie"), null);
  assert.match(await wrong.text(), /That email or password is not right/);
  assert.match(await unknown.text(), /That email or password is not right/);
});

test("anything typed into the form is shown safely, never as markup", async () => {
  const evil = '"><script>alert(1)</script>';
  const res = await logIn(evil, "x");
  const page = await res.text();
  assert.doesNotMatch(page, /<script>alert/);
  assert.match(page, /&lt;script&gt;/);
});

test("the password is never sent back", async () => {
  const res = await logIn(OWNER, "my-secret-attempt-123");
  assert.doesNotMatch(await res.text(), /my-secret-attempt-123/);
});

test("empty, missing and oversized fields are refused without a login attempt", async () => {
  assert.equal((await post("/owner/login", {})).status, 401);
  assert.equal((await post("/owner/login", { email: OWNER })).status, 401);
  assert.equal((await logIn(OWNER, "x".repeat(129))).status, 401);
  assert.equal((await logIn("e".repeat(255))).status, 401);
});

test("a correct login sets a safe cookie and opens the dashboard", async () => {
  const res = await logIn(OWNER);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/owner");

  const cookie = res.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Path=\/owner/);
  assert.doesNotMatch(cookie, /Secure/i); // this test app is not behind HTTPS
  assert.match(cookie, /Expires=/i);

  const home = await get("/owner", tokenFrom(res));
  assert.equal(home.status, 200);
  const page = await home.text();
  assert.match(page, new RegExp(OWNER.replace(/[.@]/g, "\\$&")));
  assert.match(page, /\(owner\)/);
  assert.match(page, /Log out/);
});

test("in production the cookie is HTTPS-only", async () => {
  const res = await logIn(OWNER, PASSWORD, build(true));
  assert.match(res.headers.get("set-cookie")!, /Secure/i);
});

test("every login gets a brand-new token", async () => {
  const a = tokenFrom(await logIn(OWNER));
  const b = tokenFrom(await logIn(OWNER));
  assert.ok(a && b && a !== b);
  assert.ok(a.length >= 43);
});

test("a made-up or tampered cookie gets nothing", async () => {
  assert.equal((await get("/owner", "not-a-real-token")).status, 302);
  assert.equal((await get("/owner", "x".repeat(500))).status, 302);
  const real = tokenFrom(await logIn(OWNER))!;
  assert.equal((await get("/owner", `${real}x`)).status, 302);
  assert.equal((await get("/owner", real)).status, 200);
});

test("staff log in too, and are shown as staff", async () => {
  const res = await logIn(STAFF);
  const page = await (await get("/owner", tokenFrom(res))).text();
  assert.match(page, /\(staff\)/);
});

test("someone already logged in is sent past the login form", async () => {
  const token = tokenFrom(await logIn(OWNER));
  const res = await get("/owner/login", token);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/owner");
});

test("logging out ends the session for good", async () => {
  const token = tokenFrom(await logIn(OWNER))!;
  const res = await post("/owner/logout", {}, { ...SAME_SITE, cookie: `session=${token}` });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/owner/login");
  assert.match(res.headers.get("set-cookie") ?? "", /session=;/);

  // The old token no longer works, even if someone kept a copy.
  assert.equal((await get("/owner", token)).status, 302);
});

test("a session stops working after it expires", async () => {
  clock = new Date("2026-12-09T10:00:00Z");
  const token = tokenFrom(await logIn(OWNER))!;
  assert.equal((await get("/owner", token)).status, 200);

  clock = new Date("2026-12-16T09:59:00Z"); // just under 7 days later
  assert.equal((await get("/owner", token)).status, 200);
  clock = new Date("2026-12-16T10:01:00Z"); // just over
  assert.equal((await get("/owner", token)).status, 302);
  clock = new Date("2026-12-09T10:00:00Z");
});

test("five wrong passwords lock the account, even against the right password", async () => {
  for (let i = 0; i < 4; i++) assert.equal((await logIn(LOCKME, "wrong-password-x")).status, 401);
  const fifth = await logIn(LOCKME, "wrong-password-x");
  assert.equal(fifth.status, 429);
  assert.match(await fifth.text(), /Too many wrong tries/);

  const rightButLocked = await logIn(LOCKME);
  assert.equal(rightButLocked.status, 429);
  assert.equal(rightButLocked.headers.get("set-cookie"), null);

  clock = new Date(clock.getTime() + 16 * 60_000); // after the lock ends
  const later = await logIn(LOCKME);
  assert.equal(later.status, 303);
  clock = new Date("2026-12-09T10:00:00Z");
});

test("a form posted from another website is refused", async () => {
  const token = tokenFrom(await logIn(OWNER))!;
  const evil = { host: "localhost", origin: "https://evil.example", cookie: `session=${token}` };
  assert.equal((await post("/owner/logout", {}, evil)).status, 403);
  assert.equal(
    (await post("/owner/login", { email: OWNER, password: PASSWORD }, evil)).status,
    403,
  );
  assert.equal((await get("/owner", token)).status, 200); // still logged in
});

test("a post with no origin information is refused; a matching referer is accepted", async () => {
  assert.equal(
    (await post("/owner/login", { email: OWNER, password: PASSWORD }, { host: "localhost" }))
      .status,
    403,
  );
  const viaReferer = await post(
    "/owner/login",
    { email: OWNER, password: PASSWORD },
    { host: "localhost", referer: "http://localhost/owner/login" },
  );
  assert.equal(viaReferer.status, 303);
});

test("the webhook and health check still work alongside the dashboard", async () => {
  assert.equal((await app.request("/health")).status, 200);
  assert.equal(
    (await app.request("/webhook?hub.mode=subscribe&hub.verify_token=t&hub.challenge=hi")).status,
    200,
  );
});

// ---------------------------------------------------------------- roles and account creation

test("a permission check lets owners through and keeps staff out of owner-only screens", async () => {
  const probe = new Hono<OwnerEnv>();
  probe.use("*", requireStaff({ db, now: () => clock }));
  probe.get("/settings", requireCan("edit_settings"), (c) => c.text("settings"));
  probe.get("/orders", requireCan("view_orders"), (c) => c.text("orders"));

  const owner = tokenFrom(await logIn(OWNER))!;
  const staff = tokenFrom(await logIn(STAFF))!;
  const asStaff = (path: string, token: string) =>
    probe.request(path, { headers: { cookie: `session=${token}` } });

  assert.equal((await asStaff("/settings", owner)).status, 200);
  assert.equal((await asStaff("/settings", staff)).status, 403);
  assert.equal((await asStaff("/orders", staff)).status, 200); // daily work is open to staff
  assert.equal((await probe.request("/settings")).status, 302); // nobody logged in
});

test("an account can be created for a business and then used to log in", async () => {
  const email = `new-${run}@example.com`;
  const made = await createStaffAccount(db, {
    businessSlug: `owner-${run}`,
    email,
    role: "staff",
    password: "another-long-password",
  });
  assert.ok(made.ok);
  const res = await logIn(email, "another-long-password");
  assert.equal(res.status, 303);
});

test("account creation refuses a weak password, a bad email, a taken email and an unknown business", async () => {
  const base = { businessSlug: `owner-${run}`, role: "staff" as const };
  const weak = await createStaffAccount(db, {
    ...base,
    email: `w-${run}@example.com`,
    password: "short",
  });
  assert.ok(!weak.ok && weak.reason === "weak_password");
  const bad = await createStaffAccount(db, { ...base, email: "not-an-email", password: PASSWORD });
  assert.ok(!bad.ok && bad.reason === "bad_email");
  const taken = await createStaffAccount(db, {
    ...base,
    email: OWNER.toUpperCase(),
    password: PASSWORD,
  });
  assert.ok(!taken.ok && taken.reason === "email_taken");
  const nobody = await createStaffAccount(db, {
    businessSlug: "no-such-business",
    email: `x-${run}@example.com`,
    role: "owner",
    password: PASSWORD,
  });
  assert.ok(!nobody.ok && nobody.reason === "no_such_business");
});
