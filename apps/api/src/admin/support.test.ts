import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, sql as dsql } from "drizzle-orm";
import { hashPassword } from "@app/core";
import {
  auditLog,
  clients,
  conversations,
  createDb,
  createStaffUser,
  customers,
  messages,
  phoneNumbers,
  supportGrants,
} from "@app/db";
import { createApp } from "../app.ts";
import { createAdminAccount } from "./accounts.ts";
import { describeAction } from "./support.ts";
import { describeSupportEntry } from "../owner/settings.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const PASSWORD = "a-long-good-password";
const SAME_SITE = { host: "localhost", origin: "http://localhost" };
const WA_ID = `92301${run.slice(0, 5)}7777`.slice(0, 12);

const app = createApp({
  owner: { db, secureCookies: false },
  admin: { db, secureCookies: false },
  verifyToken: "t",
  appSecret: "s",
  ingest: async () => {},
  ingestStatuses: async () => {},
  resolveTenant: async () => null,
});

let shop: string;
let rival: string;
let chat: string;
let rivalChat: string;
let n = 0;
const email = (who: string) => `${who}-${run}@example.com`;
const adminEmail = `ops-${run}@platform.example`;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      {
        name: `SupShop ${run}`,
        slug: `supshop-${run}`,
        businessType: "test",
        timezone: "Asia/Karachi",
      },
      { name: `SupRival ${run}`, slug: `suprival-${run}`, businessType: "test" },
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
  assert.ok((await createAdminAccount(db, { email: adminEmail, password: PASSWORD })).ok);

  const makeChat = async (clientId: string, waId: string, lines: string[]) => {
    n += 1;
    const [phone] = await db
      .insert(phoneNumbers)
      .values({
        clientId,
        waPhoneNumberId: `wa-sapi-${run}-${n}`,
        displayNumber: `+9200000095${n}`,
      })
      .returning({ id: phoneNumbers.id });
    const [cust] = await db
      .insert(customers)
      .values({ clientId, waId, name: "Private Customer Name" })
      .returning({ id: customers.id });
    const [conv] = await db
      .insert(conversations)
      .values({ clientId, customerId: cust!.id, phoneNumberId: phone!.id })
      .returning({ id: conversations.id });
    let at = Date.now() - lines.length * 60_000;
    for (const [i, body] of lines.entries()) {
      n += 1;
      await db.insert(messages).values({
        clientId,
        conversationId: conv!.id,
        direction: i % 2 === 0 ? "inbound" : "outbound",
        type: "text",
        body,
        waMessageId: `wamid.sapi.${run}.${n}`,
        status: i % 2 === 0 ? "received" : "sent",
        sentBy: i % 2 === 0 ? null : "assistant",
        createdAt: new Date((at += 60_000)),
      });
    }
    return conv!.id;
  };
  chat = await makeChat(shop, WA_ID, [
    "one biryani please",
    "Rs 450, anything else?",
    "<script>steal()</script> and a naan",
  ]);
  rivalChat = await makeChat(rival, `92302${run.slice(0, 5)}8888`.slice(0, 12), [
    "the rival business's private message",
  ]);
});

after(async () => {
  await db.transaction(async (tx) => {
    await tx.execute(dsql`set local session_replication_role = replica`);
    await tx.execute(
      dsql`delete from audit_log where actor_label like ${`%${run}%`} or client_id in (${shop}, ${rival})`,
    );
  });
  for (const id of [shop, rival]) await db.delete(clients).where(eq(clients.id, id));
  await db.execute(dsql`delete from admin_users where email like ${`%${run}%`}`);
  await sql.end();
});

const form = (body: Record<string, string>) => new URLSearchParams(body).toString();
async function login(prefix: "owner" | "admin", who: string, password = PASSWORD) {
  const res = await app.request(`/${prefix}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: form({ email: who, password }),
  });
  const cookie = res.headers.get("set-cookie") ?? "";
  return /(?:admin_)?session=([^;]+)/.exec(cookie)?.[1] ?? "";
}
const ownerToken = () => login("owner", email("owner"));
const staffToken = () => login("owner", email("staff"));
const adminToken = () => login("admin", adminEmail);

const get = async (path: string, cookie: string) => {
  const res = await app.request(path, { headers: { cookie } });
  return { status: res.status, text: await res.text(), headers: res.headers };
};
const post = (
  path: string,
  cookie: string,
  body: Record<string, string> = {},
  headers = SAME_SITE,
) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie, ...headers },
    body: form(body),
  });
const asOwner = (t: string) => `session=${t}`;
const asAdmin = (t: string) => `admin_session=${t}`;
const location = (res: Response) => res.headers.get("location");
const grants = (conversationId = chat) =>
  db.select().from(supportGrants).where(eq(supportGrants.conversationId, conversationId));
const activeGrant = async () =>
  (await grants()).find((g) => !g.revokedAt && g.expiresAt > new Date());

// ---------------------------------------------------------------- the owner's side

test("an owner sees the support card on a chat, staff do not", async () => {
  const owner = await get(`/owner/chats/${chat}`, asOwner(await ownerToken()));
  assert.ok(owner.text.includes("Help from support"));
  assert.ok(owner.text.includes("Let support see this chat"));
  assert.match(owner.text, /name="hours"/);

  const staff = await get(`/owner/chats/${chat}`, asOwner(await staffToken()));
  assert.equal(staff.status, 200);
  assert.ok(!staff.text.includes("Help from support"));
});

test("only an owner can let support in", async () => {
  const token = asOwner(await staffToken());
  const res = await post(`/owner/chats/${chat}/support/grant`, token, { hours: "24" });
  assert.equal(res.status, 403);
  assert.equal(await activeGrant(), undefined);
});

test("only the fixed lengths of time are accepted", async () => {
  const token = asOwner(await ownerToken());
  for (const hours of ["0", "2", "5", "100", "-1", "abc", "", "24.5"]) {
    const res = await post(`/owner/chats/${chat}/support/grant`, token, { hours });
    assert.equal(location(res), `/owner/chats/${chat}?msg=support_failed#support`, hours);
  }
  assert.equal(await activeGrant(), undefined);
});

test("an owner cannot let support into another business's chat", async () => {
  const token = asOwner(await ownerToken());
  const res = await post(`/owner/chats/${rivalChat}/support/grant`, token, { hours: "24" });
  assert.equal(res.status, 404);
  assert.equal((await grants(rivalChat)).length, 0);
});

test("a form on another website cannot let support in", async () => {
  const token = asOwner(await ownerToken());
  const res = await post(
    `/owner/chats/${chat}/support/grant`,
    token,
    { hours: "24" },
    {
      host: "localhost",
      origin: "https://evil.example",
    },
  );
  assert.equal(res.status, 403);
  assert.equal(await activeGrant(), undefined);
});

test("the owner lets support see one chat, says why, and the page shows it is open", async () => {
  const token = asOwner(await ownerToken());
  const res = await post(`/owner/chats/${chat}/support/grant`, token, {
    hours: "24",
    reason: "Replies look wrong <b>today</b>",
  });
  assert.equal(res.status, 303);
  assert.equal(location(res), `/owner/chats/${chat}?msg=support_granted#support`);
  const g = (await activeGrant())!;
  assert.ok(g);
  assert.equal(g.grantedByEmail, email("owner"));
  assert.ok(g.expiresAt.getTime() - Date.now() > 23.9 * 3_600_000);

  const page = await get(`/owner/chats/${chat}`, token);
  assert.ok(page.text.includes("Support can see this chat"));
  assert.ok(page.text.includes("End support's access now"));
  assert.ok(page.text.includes("&lt;b&gt;today&lt;/b&gt;"), "the reason is escaped");
  assert.ok(!page.text.includes("<b>today</b>"));
  assert.ok(!page.text.includes("Let support see this chat"), "no second grant form while open");
});

// ---------------------------------------------------------------- support's side

test("the admin Support screen needs an admin login, and an owner's login is not enough", async () => {
  assert.equal((await app.request("/admin/support")).status, 302);
  const owner = await get("/admin/support", asOwner(await ownerToken()));
  assert.equal(owner.status, 302);
  assert.equal(
    (
      await app.request(`/admin/support/${(await activeGrant())!.id}/open`, {
        method: "POST",
        headers: SAME_SITE,
      })
    ).status,
    302,
  );
});

test("the admin sees that the business allowed access, but no messages", async () => {
  const { status, text } = await get("/admin/support", asAdmin(await adminToken()));
  assert.equal(status, 200);
  assert.ok(text.includes(`SupShop ${run}`));
  assert.ok(text.includes("Replies look wrong"));
  assert.ok(text.includes(email("owner")));
  assert.ok(text.includes("Open chat"));
  assert.ok(!text.includes("one biryani please"));
  assert.ok(!text.includes(WA_ID));
});

test("opening a chat shows its messages, escaped, with the customer's number hidden", async () => {
  const grant = (await activeGrant())!;
  const res = await post(`/admin/support/${grant.id}/open`, asAdmin(await adminToken()));
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(text.includes("one biryani please"));
  assert.ok(text.includes("Rs 450, anything else?"));
  assert.ok(text.includes("&lt;script&gt;steal()"));
  assert.ok(!text.includes("<script>steal()"));
  assert.ok(text.includes(`…${WA_ID.slice(-4)}`));
  assert.ok(!text.includes(WA_ID), "the full number is never shown");
  assert.ok(!text.includes("Private Customer Name"));
  assert.ok(!text.includes("the rival business's private message"));
  assert.ok(text.includes("This look has been recorded"));
  assert.ok(!/<script/i.test(text.replace(/&lt;script/g, "")), "no script on the page");
});

test("a chat cannot be read by following a link, only by pressing the button", async () => {
  const grant = (await activeGrant())!;
  const res = await get(`/admin/support/${grant.id}/open`, asAdmin(await adminToken()));
  assert.equal(res.status, 404);
  assert.ok(!res.text.includes("one biryani please"));
  const crossSite = await post(
    `/admin/support/${grant.id}/open`,
    asAdmin(await adminToken()),
    {},
    {
      host: "localhost",
      origin: "https://evil.example",
    },
  );
  assert.equal(crossSite.status, 403);
});

test("every opening is recorded, and the owner can see each one in Settings", async () => {
  const grant = (await activeGrant())!;
  const token = asAdmin(await adminToken());
  const before = (await db.select().from(auditLog).where(eq(auditLog.clientId, shop))).filter(
    (e) => e.action === "support_chat_viewed",
  ).length;
  await post(`/admin/support/${grant.id}/open`, token);
  await post(`/admin/support/${grant.id}/open`, token);
  const after_ = (await db.select().from(auditLog).where(eq(auditLog.clientId, shop))).filter(
    (e) => e.action === "support_chat_viewed",
  ).length;
  assert.equal(after_ - before, 2);

  const settings = await get("/owner/settings", asOwner(await ownerToken()));
  assert.equal(settings.status, 200);
  assert.ok(settings.text.includes("Support access"));
  assert.ok(settings.text.includes("You let support see one chat"));
  assert.match(settings.text, /Support looked at a chat \(3 messages\)/);
  assert.ok(settings.text.includes(adminEmail), "who looked");
  assert.ok(settings.text.includes(`/owner/chats/${chat}`), "a link back to the chat");
});

test("the admin's own trail shows what happened, including logging in", async () => {
  const { text } = await get("/admin/support", asAdmin(await adminToken()));
  assert.ok(text.includes("Support opened a chat"));
  assert.ok(text.includes("Owner allowed support to see a chat"));
  assert.ok(text.includes("Admin logged in"));
  assert.ok(text.includes(adminEmail));
});

test("when the owner ends access, support is refused, told so, and the attempt is recorded", async () => {
  const owner = asOwner(await ownerToken());
  const grant = (await activeGrant())!;
  const res = await post(`/owner/chats/${chat}/support/${grant.id}/revoke`, owner);
  assert.equal(location(res), `/owner/chats/${chat}?msg=support_revoked#support`);
  assert.equal(await activeGrant(), undefined);

  const refused = await post(`/admin/support/${grant.id}/open`, asAdmin(await adminToken()));
  assert.equal(refused.status, 403);
  const text = await refused.text();
  assert.ok(text.includes("That access has ended"));
  assert.ok(!text.includes("one biryani please"));

  // The page escapes apostrophes (&#39;), so compare what a person reads.
  const settings = await get("/owner/settings", owner);
  const readable = settings.text.replace(/&#39;/g, "'");
  assert.ok(readable.includes("You ended support's access to a chat"));
  assert.ok(
    readable.includes("Support tried to open a chat but was refused (you had ended access)"),
  );

  // The admin no longer has anything to open.
  const list = await get("/admin/support", asAdmin(await adminToken()));
  assert.ok(list.text.includes("No business has allowed access right now"));

  // Ending it again is reported, not repeated.
  const again = await post(`/owner/chats/${chat}/support/${grant.id}/revoke`, owner);
  assert.equal(location(again), `/owner/chats/${chat}?msg=support_failed#support`);
});

test("an unknown or malformed access id is refused without leaking anything", async () => {
  const token = asAdmin(await adminToken());
  for (const id of [crypto.randomUUID(), "not-a-uuid"]) {
    const res = await post(`/admin/support/${id}/open`, token);
    assert.equal(res.status, 403, id);
    assert.ok(!(await res.text()).includes("one biryani please"));
  }
});

test("another business's owner cannot end this business's access", async () => {
  const owner = asOwner(await ownerToken());
  await post(`/owner/chats/${chat}/support/grant`, owner, { hours: "1" });
  const grant = (await activeGrant())!;
  const rivalOwner = asOwner(await login("owner", email("rival")));
  const res = await post(`/owner/chats/${chat}/support/${grant.id}/revoke`, rivalOwner);
  assert.equal(location(res), `/owner/chats/${chat}?msg=support_failed#support`);
  assert.ok(await activeGrant(), "still open");
});

test("the log's wording is plain, and unknown entries are shown as they are", () => {
  const entry = (action: string, detail: Record<string, unknown> = {}) => ({
    id: "x",
    at: new Date(),
    actorType: "admin",
    actorLabel: "a",
    action,
    subjectId: null,
    detail,
  });
  assert.equal(
    describeSupportEntry(entry("support_chat_viewed", { messages: 1 })),
    "Support looked at a chat (1 message)",
  );
  assert.equal(describeSupportEntry(entry("support_chat_viewed")), "Support looked at a chat");
  assert.match(
    describeSupportEntry(entry("support_view_denied", { why: "expired" })),
    /access had run out/,
  );
  assert.match(
    describeSupportEntry(entry("support_view_denied", { why: "no_such_grant" })),
    /no access/,
  );
  assert.equal(describeSupportEntry(entry("something_new")), "something_new");
  assert.equal(describeAction("admin_login"), "Admin logged in");
  assert.equal(describeAction("something_new"), "something_new");
});
