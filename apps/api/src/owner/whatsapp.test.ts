import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import {
  FakeMetaOnboardingClient,
  FakeWhatsAppClient,
  createLogger,
  createSecretBox,
  generateEncryptionKey,
  hashPassword,
  type OnboardingStep,
} from "@app/core";
import { clients, createDb, createStaffUser, phoneNumbers } from "@app/db";
import { createApp } from "../app.ts";
import type { ConnectDeps } from "../onboarding/connect.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const PASSWORD = "a-long-good-password";
const SAME_SITE = { host: "localhost", origin: "http://localhost" };
const SIGNUP = { appId: "APP-1234", configId: "CONFIG-5678", apiVersion: "v21.0" };
const box = createSecretBox(generateEncryptionKey());
const WABA = "9988776655";
let shop: string;
let rival: string;
let n = 0;
const email = (who: string) => `${who}-${run}@example.com`;
const freshNumber = () => `2${Date.now()}${(n += 1)}`.slice(0, 15).padEnd(12, "0");

/** An app wired the way server.ts does it, with fakes for Meta and WhatsApp. */
function makeApp(
  opts: {
    configured?: boolean;
    signup?: boolean;
    failAt?: { step: OnboardingStep; status: number };
  } = {},
) {
  const meta = new FakeMetaOnboardingClient({ failAt: opts.failAt });
  const whatsapp = new FakeWhatsAppClient();
  const connect: ConnectDeps = {
    db,
    meta,
    whatsapp,
    secretBox: box,
    log: createLogger({ service: "test", level: "silent" }),
    newPin: () => "135790",
  };
  const app = createApp({
    owner: {
      db,
      secureCookies: false,
      whatsappSetup:
        opts.configured === false
          ? undefined
          : { signup: opts.signup === false ? undefined : SIGNUP, connect },
    },
    verifyToken: "t",
    appSecret: "the-app-secret-must-not-leak",
    ingest: async () => {},
    ingestStatuses: async () => {},
    resolveTenant: async () => null,
  });
  return { app, meta, whatsapp };
}
const normal = makeApp();

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      {
        name: "WaShop",
        slug: `washop-${run}`,
        businessType: "test",
        settings: { alerts: { phone: "+92 300 7654321", newOrders: true } },
      },
      { name: "WaRival", slug: `warival-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  shop = rows[0]!.id;
  rival = rows[1]!.id;
  const passwordHash = await hashPassword(PASSWORD);
  await createStaffUser(db, { clientId: shop, email: email("owner"), role: "owner", passwordHash });
  await createStaffUser(db, { clientId: shop, email: email("staff"), role: "staff", passwordHash });
  await createStaffUser(db, {
    clientId: rival,
    email: email("rival"),
    role: "owner",
    passwordHash,
  });
});
after(async () => {
  for (const id of [shop, rival]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

async function login(who: string) {
  const res = await normal.app.request("/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: new URLSearchParams({ email: email(who), password: PASSWORD }).toString(),
  });
  return `session=${/session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
}
type App = ReturnType<typeof makeApp>["app"];
const page = async (app: App, path: string, cookie: string) => {
  const res = await app.request(path, { headers: { cookie } });
  return {
    status: res.status,
    text: await res.text(),
    csp: res.headers.get("content-security-policy") ?? "",
  };
};
const postJson = (
  app: App,
  body: unknown,
  cookie: string,
  headers: Record<string, string> = SAME_SITE,
) =>
  app.request("/owner/settings/whatsapp/connect", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const row = async (id: string) =>
  (await db.select().from(phoneNumbers).where(eq(phoneNumbers.waPhoneNumberId, id)))[0];

// ---------------------------------------------------------------- who can use it, and what shows

test("the WhatsApp settings page needs a login, and only an owner can open it", async () => {
  assert.equal((await normal.app.request("/owner/settings/whatsapp")).status, 302);
  assert.equal(
    (await page(normal.app, "/owner/settings/whatsapp", await login("staff"))).status,
    403,
  );
  assert.equal(
    (await page(normal.app, "/owner/settings/whatsapp", await login("owner"))).status,
    200,
  );
});

test("Settings links to the WhatsApp page", async () => {
  const { text } = await page(normal.app, "/owner/settings", await login("owner"));
  assert.ok(text.includes('href="/owner/settings/whatsapp"'));
});

test("with a Meta app set up, the page shows the button and the script", async () => {
  const { text, csp } = await page(normal.app, "/owner/settings/whatsapp", await login("owner"));
  assert.match(text, /id="connect-whatsapp"/);
  assert.ok(text.includes('data-app-id="APP-1234"'));
  assert.ok(text.includes('data-config-id="CONFIG-5678"'));
  assert.ok(text.includes('src="/owner/embedded-signup.js"'));
  assert.ok(!text.includes("the-app-secret-must-not-leak"));
  // Only this page may use Meta's script and windows.
  assert.match(csp, /script-src 'self' https:\/\/connect\.facebook\.net/);
  assert.match(csp, /frame-src https:\/\/www\.facebook\.com/);
  assert.match(csp, /frame-ancestors 'none'/);
});

test("every other dashboard page keeps the strict policy with nothing from Facebook", async () => {
  const cookie = await login("owner");
  for (const path of [
    "/owner",
    "/owner/settings",
    "/owner/chats",
    "/owner/bookings",
    "/owner/settings/whatsapp/../../orders",
  ]) {
    const { csp } = await page(normal.app, path, cookie);
    assert.ok(!csp.includes("facebook"), path);
    assert.match(csp, /script-src 'self';/, path);
  }
});

test("without a Meta app the page says connecting is not switched on, shows no button, and stays strict", async () => {
  for (const app of [makeApp({ configured: false }).app, makeApp({ signup: false }).app]) {
    const { text, csp } = await page(app, "/owner/settings/whatsapp", await login("owner"));
    assert.ok(text.includes("not switched on yet"));
    assert.ok(!text.includes("connect-whatsapp"));
    assert.ok(!text.includes("embedded-signup.js"));
    assert.ok(!csp.includes("facebook"));
  }
});

test("the sign-in script is served, talks only to our server, and holds no secret", async () => {
  const res = await normal.app.request("/owner/embedded-signup.js");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /javascript/);
  const js = await res.text();
  assert.ok(js.includes("/owner/settings/whatsapp/connect"));
  assert.ok(js.includes("https://www.facebook.com"), "it checks who a message came from");
  assert.ok(js.includes("event.origin"));
  for (const secret of ["the-app-secret-must-not-leak", "APP-1234", "CONFIG-5678"]) {
    assert.ok(!js.includes(secret), `the script must not contain ${secret}`);
  }
});

// ---------------------------------------------------------------- connecting

test("the script's result connects the number, saves it encrypted, and sends a test message", async () => {
  const { app, meta, whatsapp } = makeApp();
  const id = freshNumber();
  const res = await postJson(
    app,
    { code: "the-code", wabaId: WABA, phoneNumberId: id },
    await login("owner"),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; message: string; testMessage: string };
  assert.equal(body.ok, true);
  assert.match(body.message, /\+92 300 1234567 is connected\./);
  assert.match(body.message, /test message was sent to your alert number/);
  assert.equal(body.testMessage, "sent");

  const saved = (await row(id))!;
  assert.deepEqual([saved.clientId, saved.connectionStatus], [shop, "connected"]);
  assert.equal(box.decrypt(saved.accessTokenEncrypted!, id), "fake-token-for-the-code");
  assert.deepEqual(
    meta.calls.map((c) => c.step),
    ["exchange_code", "number_details", "subscribe_app", "register_number"],
  );
  // The sample message goes to the business's own alert number from Settings.
  assert.equal(whatsapp.sentTemplates[0]!.to, "923007654321");
  assert.ok(!JSON.stringify(body).includes("fake-token"));
});

test("a business with no alert number connects fine and just skips the sample message", async () => {
  const { app, whatsapp } = makeApp();
  const rivalCookie = await (async () => {
    const res = await normal.app.request("/owner/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
      body: new URLSearchParams({ email: email("rival"), password: PASSWORD }).toString(),
    });
    return `session=${/session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
  })();
  const res = await postJson(
    app,
    { code: "c", wabaId: WABA, phoneNumberId: freshNumber() },
    rivalCookie,
  );
  const body = (await res.json()) as { ok: boolean; message: string };
  assert.equal(body.ok, true);
  assert.ok(!/test message/.test(body.message));
  assert.equal(whatsapp.sentTemplates.length, 0);
});

test("when Meta refuses, the owner gets a plain message and nothing is saved", async () => {
  const { app } = makeApp({ failAt: { step: "exchange_code", status: 400 } });
  const id = freshNumber();
  const res = await postJson(
    app,
    { code: "bad", wabaId: WABA, phoneNumberId: id },
    await login("owner"),
  );
  assert.equal(res.status, 422);
  const body = (await res.json()) as { ok: boolean; message: string };
  assert.equal(body.ok, false);
  assert.match(body.message, /start the connection again/);
  assert.equal(await row(id), undefined);
});

test("garbled input, a number someone else has, and an app that is not set up are all refused", async () => {
  const cookie = await login("owner");
  assert.equal((await postJson(normal.app, "not json at all", cookie)).status, 422);
  assert.equal(
    (await postJson(normal.app, { code: "c", wabaId: "x", phoneNumberId: "y" }, cookie)).status,
    422,
  );
  assert.equal((await postJson(normal.app, [1, 2, 3], cookie)).status, 422);

  const taken = freshNumber();
  const theirs = makeApp();
  const rivalLogin = await normal.app.request("/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: new URLSearchParams({ email: email("rival"), password: PASSWORD }).toString(),
  });
  const rivalCookie = `session=${/session=([^;]+)/.exec(rivalLogin.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
  assert.equal(
    (await postJson(theirs.app, { code: "c", wabaId: WABA, phoneNumberId: taken }, rivalCookie))
      .status,
    200,
  );
  const mine = makeApp();
  const res = await postJson(mine.app, { code: "c", wabaId: WABA, phoneNumberId: taken }, cookie);
  assert.equal(res.status, 422);
  assert.match(((await res.json()) as { message: string }).message, /another business/);
  assert.equal(mine.meta.calls.length, 0);
  assert.equal((await row(taken))!.clientId, rival, "still theirs");

  const off = makeApp({ configured: false });
  assert.equal(
    (await postJson(off.app, { code: "c", wabaId: WABA, phoneNumberId: freshNumber() }, cookie))
      .status,
    501,
  );
});

test("staff, strangers and other websites cannot connect a number", async () => {
  const id = freshNumber();
  const body = { code: "c", wabaId: WABA, phoneNumberId: id };
  assert.equal((await postJson(normal.app, body, await login("staff"))).status, 403);
  assert.equal((await postJson(normal.app, body, "")).status, 302);
  assert.equal(
    (
      await postJson(normal.app, body, await login("owner"), {
        host: "localhost",
        origin: "https://evil.example",
      })
    ).status,
    403,
  );
  assert.equal(await row(id), undefined);
});

// ---------------------------------------------------------------- seeing and retrying

test("the page lists each number with its state, and never a token or PIN", async () => {
  const cookie = await login("owner");
  const ok = freshNumber();
  await postJson(makeApp().app, { code: "list-me", wabaId: WABA, phoneNumberId: ok }, cookie);
  const { text } = await page(normal.app, "/owner/settings/whatsapp", cookie);
  assert.ok(text.includes("+92 300 1234567"));
  assert.ok(text.includes("Connected"));
  assert.ok(!text.includes("fake-token"));
  assert.ok(!text.includes("135790"), "the PIN is never shown");
  const saved = (await row(ok))!;
  assert.ok(!text.includes(saved.accessTokenEncrypted!));
  assert.ok(!text.includes(saved.registrationPinEncrypted!));
});

test("a connection that stopped shows why and can be retried without going through Meta again", async () => {
  const cookie = await login("owner");
  const id = freshNumber();
  const broken = makeApp({ failAt: { step: "register_number", status: 500 } });
  const res = await postJson(broken.app, { code: "once", wabaId: WABA, phoneNumberId: id }, cookie);
  assert.equal(res.status, 422);
  const stopped = (await row(id))!;
  assert.equal(stopped.connectionStatus, "failed");

  const shown = await page(normal.app, "/owner/settings/whatsapp", cookie);
  assert.ok(shown.text.includes("Stopped"));
  assert.match(shown.text, /register_number: Meta would not register the number/);
  assert.ok(shown.text.includes(`/owner/settings/whatsapp/${stopped.id}/retry`));

  // Meta has recovered: the retry uses the saved token, so no new code is needed.
  const working = makeApp();
  const retry = await working.app.request(`/owner/settings/whatsapp/${stopped.id}/retry`, {
    method: "POST",
    headers: { cookie, ...SAME_SITE },
  });
  assert.equal(retry.status, 303);
  assert.equal(retry.headers.get("location"), "/owner/settings/whatsapp?msg=retried");
  assert.deepEqual(
    working.meta.calls.map((c) => c.step),
    ["subscribe_app", "register_number"],
  );
  assert.equal((await row(id))!.connectionStatus, "connected");
  assert.equal(working.whatsapp.sentTemplates.length, 1, "the sample message goes out on success");

  const after_ = await page(normal.app, "/owner/settings/whatsapp?msg=retried", cookie);
  assert.ok(after_.text.includes("Connected. The number is ready to use."));
});

test("a retry that fails again says so and keeps the number for another try", async () => {
  const cookie = await login("owner");
  const id = freshNumber();
  await postJson(
    makeApp({ failAt: { step: "subscribe_app", status: 500 } }).app,
    { code: "c", wabaId: WABA, phoneNumberId: id },
    cookie,
  );
  const saved = (await row(id))!;
  const again = await makeApp({ failAt: { step: "subscribe_app", status: 500 } }).app.request(
    `/owner/settings/whatsapp/${saved.id}/retry`,
    { method: "POST", headers: { cookie, ...SAME_SITE } },
  );
  assert.equal(again.headers.get("location"), "/owner/settings/whatsapp?msg=retry_failed");
  assert.equal((await row(id))!.connectionStatus, "failed");
});

test("a retry on someone else's number, a missing one or a malformed id does nothing", async () => {
  const cookie = await login("owner");
  const mine = freshNumber();
  await postJson(
    makeApp({ failAt: { step: "register_number", status: 500 } }).app,
    { code: "c", wabaId: WABA, phoneNumberId: mine },
    cookie,
  );
  const savedId = (await row(mine))!.id;

  const { app, meta } = makeApp();
  const rivalLogin = await normal.app.request("/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: new URLSearchParams({ email: email("rival"), password: PASSWORD }).toString(),
  });
  const rivalCookie = `session=${/session=([^;]+)/.exec(rivalLogin.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
  const post = (id: string, c: string) =>
    app.request(`/owner/settings/whatsapp/${id}/retry`, {
      method: "POST",
      headers: { cookie: c, ...SAME_SITE },
    });

  assert.equal(
    (await post(savedId, rivalCookie)).headers.get("location"),
    "/owner/settings/whatsapp?msg=retry_unavailable",
  );
  assert.equal(
    (await post(crypto.randomUUID(), cookie)).headers.get("location"),
    "/owner/settings/whatsapp?msg=retry_unavailable",
  );
  assert.equal((await post("not-a-uuid", cookie)).status, 404);
  assert.equal((await post(savedId, await login("staff"))).status, 403);
  assert.equal(meta.calls.length, 0);
  assert.equal((await row(mine))!.connectionStatus, "failed", "untouched");
});
