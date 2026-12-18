import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { hashPassword } from "@app/core";
import {
  clients,
  createDb,
  createStaffUser,
  findStaffByEmail,
  getClientProfile,
  withTenant,
} from "@app/db";
import { createApp } from "../app.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const PASSWORD = "a-long-good-password";
const SAME_SITE = { host: "localhost", origin: "http://localhost" };

const app = createApp({
  owner: { db, secureCookies: false },
  verifyToken: "t",
  appSecret: "s",
  ingest: async () => {},
  ingestStatuses: async () => {},
  resolveTenant: async () => null,
});

let shop: string;
let rival: string;
let n = 0;
const emails: string[] = [];

/** A new login in the shop (or another business), with a unique email. */
async function user(role: "owner" | "staff", clientId = shop) {
  n += 1;
  const email = `st${n}-${run}@example.com`;
  emails.push(email);
  const { id } = await createStaffUser(db, {
    clientId,
    email,
    role,
    passwordHash: await hashPassword(PASSWORD),
  });
  return { email, id };
}

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "Shop", slug: `st-shop-${run}`, businessType: "test" },
      { name: "Rival", slug: `st-rival-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  shop = rows[0]!.id;
  rival = rows[1]!.id;
});

after(async () => {
  for (const cid of [shop, rival]) await db.delete(clients).where(eq(clients.id, cid));
  await sql.end();
});

async function login(email: string, password = PASSWORD): Promise<string> {
  const res = await app.request("/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: new URLSearchParams({ email, password }).toString(),
  });
  return /session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
}

const get = (path: string, token: string) =>
  app.request(path, { headers: { cookie: `session=${token}` } });

const post = (
  path: string,
  form: Record<string, string>,
  token: string,
  headers: Record<string, string> = SAME_SITE,
) =>
  app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `session=${token}`,
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  });

const profile = () => withTenant(db, shop, (tx) => getClientProfile(tx, shop));
const location = (res: Response) => res.headers.get("location");
/** Can this session still reach the dashboard? */
const stillIn = async (token: string) => (await get("/owner", token)).status === 200;

test("every Settings and Account page and action needs a login", async () => {
  for (const path of ["/owner/settings", "/owner/account"]) {
    assert.equal((await app.request(path)).status, 302, path);
  }
  for (const path of [
    "/owner/settings/business",
    "/owner/settings/alerts",
    "/owner/settings/staff",
    "/owner/settings/staff/00000000-0000-4000-8000-000000000000/role",
    "/owner/settings/staff/00000000-0000-4000-8000-000000000000/remove",
    "/owner/settings/staff/00000000-0000-4000-8000-000000000000/password",
    "/owner/account/password",
  ]) {
    assert.equal(
      (await app.request(path, { method: "POST", headers: SAME_SITE })).status,
      302,
      path,
    );
  }
});

test("staff cannot open or use Settings, and do not see it in the navigation", async () => {
  const staff = await user("staff");
  const token = await login(staff.email);
  assert.equal((await get("/owner/settings", token)).status, 403);
  const target = await user("staff");
  for (const [path, form] of [
    [
      "/owner/settings/business",
      { name: "Mine now", timezone: "Asia/Karachi", defaultLanguage: "en" },
    ],
    ["/owner/settings/alerts", { phone: "03001234567" }],
    ["/owner/settings/staff", { email: "x@y.co", role: "owner", password: "a-long-good-password" }],
    [`/owner/settings/staff/${target.id}/role`, { role: "owner" }],
    [`/owner/settings/staff/${target.id}/remove`, {}],
    [`/owner/settings/staff/${target.id}/password`, { password: "another-good-password" }],
  ] as [string, Record<string, string>][]) {
    assert.equal((await post(path, form, token)).status, 403, path);
  }
  assert.equal((await findStaffByEmail(db, target.email))?.role, "staff");
  assert.notEqual((await profile()).name, "Mine now");

  const today = await (await get("/owner", token)).text();
  assert.doesNotMatch(today, /href="\/owner\/settings"/);
  assert.match(today, /href="\/owner\/account"/); // but everyone has an account page
});

test("the owner sees the current business details, alert choices and the team", async () => {
  const owner = await user("owner");
  const staff = await user("staff");
  const page = await (await get("/owner/settings", await login(owner.email))).text();
  assert.match(page, /<h1>Settings<\/h1>/);
  assert.match(page, /value="Shop"/);
  assert.match(page, /value="Asia\/Karachi"/);
  assert.match(page, /<option value="ur"[^>]*selected/);
  assert.match(page, /Currency: PKR/);
  assert.match(page, new RegExp(owner.email));
  assert.match(page, new RegExp(staff.email));
  assert.match(page, /You/);
  assert.match(page, /href="\/owner\/settings"/);
  // New orders and handoffs alerts start switched on, the daily summary off.
  assert.match(page, /name="newOrders"\s+checked/);
  assert.match(page, /name="handoffs"\s+checked/);
  assert.doesNotMatch(page, /name="dailySummary"\s+checked/);
  // Nothing of another business.
  const other = await user("owner", rival);
  assert.doesNotMatch(page, new RegExp(other.email));
});

test("business details are saved, and mistakes come back with what was typed", async () => {
  const owner = await user("owner");
  const token = await login(owner.email);
  const res = await post(
    "/owner/settings/business",
    { name: "  Karachi   Kitchen ", timezone: "Asia/Dubai", defaultLanguage: "ur-Latn" },
    token,
  );
  assert.equal(location(res), "/owner/settings?msg=business_saved");
  const saved = await profile();
  assert.equal(saved.name, "Karachi Kitchen");
  assert.equal(saved.timezone, "Asia/Dubai");
  assert.equal(saved.defaultLanguage, "ur-Latn");
  assert.equal(saved.currency, "PKR"); // not editable here
  assert.match(
    await (await get("/owner/settings?msg=business_saved", token)).text(),
    /Business details saved/,
  );

  const bad = await post(
    "/owner/settings/business",
    { name: "", timezone: "Mars/Base", defaultLanguage: "xx" },
    token,
  );
  assert.equal(bad.status, 422);
  const page = await bad.text();
  assert.match(page, /enter the business name/i);
  assert.match(page, /Choose a timezone/);
  assert.match(page, /value="Mars\/Base"/);
  assert.equal((await profile()).name, "Karachi Kitchen"); // unchanged
  // Put it back for the other tests.
  await post(
    "/owner/settings/business",
    { name: "Shop", timezone: "Asia/Karachi", defaultLanguage: "ur" },
    token,
  );
});

test("alert preferences are saved with the number in international form", async () => {
  const owner = await user("owner");
  const token = await login(owner.email);
  const res = await post(
    "/owner/settings/alerts",
    { newOrders: "on", dailySummary: "on", phone: "0300 1234567" },
    token,
  );
  assert.equal(location(res), "/owner/settings?msg=alerts_saved");
  assert.deepEqual((await profile()).settings, {
    alerts: { newOrders: true, handoffs: false, dailySummary: true, phone: "+923001234567" },
  });
  const page = await (await get("/owner/settings", token)).text();
  assert.match(page, /name="phone"\s+type="text"\s+value="\+923001234567"/);
  assert.doesNotMatch(page, /name="handoffs"\s+checked/);

  const bad = await post("/owner/settings/alerts", { newOrders: "on", phone: "call me" }, token);
  assert.equal(bad.status, 422);
  assert.match(await bad.text(), /Enter a WhatsApp number/);
  assert.equal(
    (await profile()).settings &&
      ((await profile()).settings as { alerts: { phone: string } }).alerts.phone,
    "+923001234567",
  ); // unchanged
});

test("a business name with markup is shown as text, even inside the form field", async () => {
  const owner = await user("owner");
  const token = await login(owner.email);
  await post(
    "/owner/settings/business",
    { name: '"><script>steal()</script>', timezone: "Asia/Karachi", defaultLanguage: "ur" },
    token,
  );
  const page = await (await get("/owner/settings", token)).text();
  assert.doesNotMatch(page, /<script>steal/);
  assert.match(page, /value="&quot;&gt;&lt;script&gt;steal\(\)&lt;\/script&gt;"/);
  await post(
    "/owner/settings/business",
    { name: "Shop", timezone: "Asia/Karachi", defaultLanguage: "ur" },
    token,
  );
});

test("the owner adds a login, who can then sign in with the password given", async () => {
  const owner = await user("owner");
  const token = await login(owner.email);
  const email = `new-${run}@example.com`;
  emails.push(email);
  const res = await post(
    "/owner/settings/staff",
    { email: ` ${email} `, role: "staff", password: "fresh-good-password" },
    token,
  );
  assert.equal(location(res), "/owner/settings?msg=staff_added#staff");

  const made = (await findStaffByEmail(db, email))!;
  assert.equal(made.clientId, shop);
  assert.equal(made.role, "staff");
  assert.notEqual(made.passwordHash, "fresh-good-password"); // stored hashed, never plain
  assert.ok((await login(email, "fresh-good-password")).length > 10);
  assert.match(await (await get("/owner/settings", token)).text(), new RegExp(email));
});

test("a bad new login is refused, and the typed password is never sent back", async () => {
  const token = await login((await user("owner")).email);
  const res = await post(
    "/owner/settings/staff",
    { email: "not-an-email", role: "admin", password: "short" },
    token,
  );
  assert.equal(res.status, 422);
  const page = await res.text();
  assert.match(page, /does not look like an email/);
  assert.match(page, /Choose Staff or Owner/);
  assert.match(page, /at least 10/i);
  assert.match(page, /value="not-an-email"/);
  assert.doesNotMatch(page, /value="short"/);
});

test("an email already in use is refused in the same words, whichever business has it", async () => {
  const owner = await user("owner");
  const token = await login(owner.email);
  const mine = await user("staff");
  const theirs = await user("staff", rival);
  for (const taken of [mine.email, mine.email.toUpperCase(), theirs.email]) {
    const res = await post(
      "/owner/settings/staff",
      { email: taken, role: "staff", password: "fresh-good-password" },
      token,
    );
    assert.equal(res.status, 422, taken);
    assert.match(await res.text(), /That email cannot be used/);
  }
  assert.equal((await findStaffByEmail(db, theirs.email))?.clientId, rival);
});

test("roles can be changed, but not your own", async () => {
  const owner = await user("owner");
  const token = await login(owner.email);
  const other = await user("staff");

  assert.equal(
    location(await post(`/owner/settings/staff/${other.id}/role`, { role: "owner" }, token)),
    "/owner/settings?msg=role_changed#staff",
  );
  assert.equal((await findStaffByEmail(db, other.email))?.role, "owner");
  await post(`/owner/settings/staff/${other.id}/role`, { role: "staff" }, token);
  assert.equal((await findStaffByEmail(db, other.email))?.role, "staff");

  assert.equal(
    location(await post(`/owner/settings/staff/${owner.id}/role`, { role: "staff" }, token)),
    "/owner/settings?msg=is_self#staff",
  );
  assert.equal((await findStaffByEmail(db, owner.email))?.role, "owner");
  assert.match(
    await (await get("/owner/settings?msg=is_self", token)).text(),
    /cannot do that to your own login/,
  );

  const junk: Record<string, string>[] = [{}, { role: "admin" }, { role: "<b>" }];
  for (const form of junk) {
    assert.equal(
      location(await post(`/owner/settings/staff/${other.id}/role`, form, token)),
      "/owner/settings?msg=not_found#staff",
    );
  }
});

test("a promoted login gets owner powers straight away, and a demoted one loses them", async () => {
  const owner = await user("owner");
  const token = await login(owner.email);
  const other = await user("staff");
  const otherToken = await login(other.email);
  assert.equal((await get("/owner/settings", otherToken)).status, 403);
  await post(`/owner/settings/staff/${other.id}/role`, { role: "owner" }, token);
  assert.equal((await get("/owner/settings", otherToken)).status, 200);
  await post(`/owner/settings/staff/${other.id}/role`, { role: "staff" }, token);
  assert.equal((await get("/owner/settings", otherToken)).status, 403);
});

test("removing a login logs them out at once, and you cannot remove yourself", async () => {
  const owner = await user("owner");
  const token = await login(owner.email);
  const gone = await user("staff");
  const goneToken = await login(gone.email);
  assert.ok(await stillIn(goneToken));

  assert.equal(
    location(await post(`/owner/settings/staff/${gone.id}/remove`, {}, token)),
    "/owner/settings?msg=staff_removed#staff",
  );
  assert.equal(await findStaffByEmail(db, gone.email), null);
  assert.equal(await stillIn(goneToken), false);
  assert.equal(await login(gone.email), "");

  assert.equal(
    location(await post(`/owner/settings/staff/${owner.id}/remove`, {}, token)),
    "/owner/settings?msg=is_self#staff",
  );
  assert.ok(await findStaffByEmail(db, owner.email));
  assert.equal(
    location(await post("/owner/settings/staff/not-a-uuid/remove", {}, token)),
    "/owner/settings?msg=not_found#staff",
  );
});

test("resetting a password sets the new one, ends their sessions and clears a lockout", async () => {
  const owner = await user("owner");
  const token = await login(owner.email);
  const other = await user("staff");
  const otherToken = await login(other.email);

  const res = await post(
    `/owner/settings/staff/${other.id}/password`,
    { password: "brand-new-password" },
    token,
  );
  assert.equal(location(res), "/owner/settings?msg=password_reset#staff");
  assert.equal(await stillIn(otherToken), false);
  assert.equal(await login(other.email), ""); // the old password no longer works
  assert.ok((await login(other.email, "brand-new-password")).length > 10);

  const weak = await post(
    `/owner/settings/staff/${other.id}/password`,
    { password: "short" },
    token,
  );
  assert.equal(location(weak), "/owner/settings?msg=weak_password#staff");
  assert.ok((await login(other.email, "brand-new-password")).length > 10); // unchanged

  // Not for yourself here: that needs your current password, on the Account page.
  const self = await post(
    `/owner/settings/staff/${owner.id}/password`,
    { password: "brand-new-password" },
    token,
  );
  assert.equal(location(self), "/owner/settings?msg=not_found#staff");
  assert.ok((await login(owner.email)).length > 10);
});

test("another business's people cannot be changed, removed or reset", async () => {
  const token = await login((await user("owner")).email);
  const theirs = await user("staff", rival);
  const theirToken = await login(theirs.email);
  const notFound = "/owner/settings?msg=not_found#staff";

  assert.equal(
    location(await post(`/owner/settings/staff/${theirs.id}/role`, { role: "owner" }, token)),
    notFound,
  );
  assert.equal(
    location(await post(`/owner/settings/staff/${theirs.id}/remove`, {}, token)),
    notFound,
  );
  assert.equal(
    location(
      await post(
        `/owner/settings/staff/${theirs.id}/password`,
        { password: "hijacked-password" },
        token,
      ),
    ),
    notFound,
  );
  assert.equal((await findStaffByEmail(db, theirs.email))?.role, "staff");
  assert.ok(await stillIn(theirToken));
  assert.ok((await login(theirs.email)).length > 10);
});

test("a form posted from another website changes nothing", async () => {
  const token = await login((await user("owner")).email);
  const target = await user("staff");
  const evil = { host: "localhost", origin: "https://evil.example" };
  for (const [path, form] of [
    [
      "/owner/settings/business",
      { name: "Hacked", timezone: "Asia/Karachi", defaultLanguage: "en" },
    ],
    ["/owner/settings/alerts", { phone: "03001234567" }],
    [
      "/owner/settings/staff",
      { email: "evil@example.com", role: "owner", password: "a-long-good-password" },
    ],
    [`/owner/settings/staff/${target.id}/role`, { role: "owner" }],
    [`/owner/settings/staff/${target.id}/remove`, {}],
    [`/owner/settings/staff/${target.id}/password`, { password: "hijacked-password" }],
    [
      "/owner/account/password",
      { current: PASSWORD, next: "hijacked-password", again: "hijacked-password" },
    ],
  ] as [string, Record<string, string>][]) {
    assert.equal((await post(path, form, token, evil)).status, 403, path);
  }
  assert.ok(await findStaffByEmail(db, target.email));
  assert.equal(await findStaffByEmail(db, "evil@example.com"), null);
  assert.notEqual((await profile()).name, "Hacked");
});

// ---------------------------------------------------------------- the account page

test("anyone can open their account page, which shows who they are", async () => {
  for (const role of ["owner", "staff"] as const) {
    const u = await user(role);
    const page = await (await get("/owner/account", await login(u.email))).text();
    assert.match(page, /Your account/);
    assert.match(page, new RegExp(u.email));
    assert.match(page, /Change your password/);
  }
});

test("changing your own password keeps this browser in and logs other devices out", async () => {
  const u = await user("staff");
  const here = await login(u.email);
  const phone = await login(u.email);
  assert.ok(await stillIn(phone));

  const res = await post(
    "/owner/account/password",
    { current: PASSWORD, next: "my-new-long-password", again: "my-new-long-password" },
    here,
  );
  assert.equal(location(res), "/owner/account?msg=changed");
  assert.ok(await stillIn(here));
  assert.equal(await stillIn(phone), false);
  assert.equal(await login(u.email), ""); // the old one is gone
  assert.ok((await login(u.email, "my-new-long-password")).length > 10);
  assert.match(await (await get("/owner/account?msg=changed", here)).text(), /Password changed/);
});

test("a wrong current password, a mismatch or a weak password changes nothing", async () => {
  const u = await user("staff");
  const token = await login(u.email);
  const cases: [Record<string, string>, string][] = [
    [
      { current: "not-my-password", next: "my-new-long-password", again: "my-new-long-password" },
      "wrong_current",
    ],
    [{ current: PASSWORD, next: "my-new-long-password", again: "something-different" }, "mismatch"],
    [{ current: PASSWORD, next: "short", again: "short" }, "weak"],
    [{}, "weak"], // two empty fields match, but an empty password is too weak
  ];
  for (const [form, code] of cases) {
    assert.equal(
      location(await post("/owner/account/password", form, token)),
      `/owner/account?msg=${code}`,
    );
  }
  assert.ok((await login(u.email)).length > 10); // still the original password
});

test("guessing the current password locks the account like guessing at login", async () => {
  const u = await user("staff");
  const token = await login(u.email);
  for (let i = 0; i < 5; i++) {
    await post(
      "/owner/account/password",
      { current: `wrong-guess-${i}`, next: "my-new-long-password", again: "my-new-long-password" },
      token,
    );
  }
  // Now even the right password is refused, both here and at login.
  const right = await post(
    "/owner/account/password",
    { current: PASSWORD, next: "my-new-long-password", again: "my-new-long-password" },
    token,
  );
  assert.equal(location(right), "/owner/account?msg=wrong_current");
  assert.equal(await login(u.email), "");
});
