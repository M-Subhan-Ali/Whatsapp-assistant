import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { hashPassword, parseWeeklyHours } from "@app/core";
import {
  clients,
  createDb,
  createItem,
  createStaffUser,
  getHours,
  getItem,
  knowledgeItems,
  listKnowledge,
  searchMenu,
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
const email = (n: string) => `${n}-${run}@example.com`;
const id: Record<string, string> = {};

const tenant = <T>(clientId: string, fn: Parameters<typeof withTenant<T>>[2]) =>
  withTenant(db, clientId, fn);

async function seed(
  key: string,
  clientId: string,
  o: {
    kind: "menu_item" | "service" | "faq" | "policy";
    name: string;
    description?: string;
    priceMinor?: number;
    durationMinutes?: number;
    available?: boolean;
    aliases?: string[];
  },
) {
  const res = await tenant(clientId, (tx) =>
    createItem(tx, clientId, {
      kind: o.kind,
      name: o.name,
      description: o.description ?? null,
      priceMinor: o.priceMinor ?? null,
      durationMinutes: o.durationMinutes ?? null,
      bufferMinutes: 0,
      available: o.available ?? true,
      data: o.aliases ? { aliases: o.aliases } : {},
    }),
  );
  assert.ok(res.ok);
  if (res.ok) id[key] = res.id;
}

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "Shop", slug: `mn-shop-${run}`, businessType: "test" },
      { name: "Rival", slug: `mn-rival-${run}`, businessType: "test" },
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

  await seed("biryani", shop, {
    kind: "menu_item",
    name: "Chicken Biryani",
    description: "Single plate",
    priceMinor: 45000,
    aliases: ["biryani", "murghi biryani"],
  });
  await seed("karahi", shop, {
    kind: "menu_item",
    name: "Karahi",
    priceMinor: 120050,
    available: false,
  });
  await seed("evil", shop, {
    kind: "menu_item",
    name: '"><script>steal()</script>',
    description: "<img src=x onerror=alert(1)>",
    priceMinor: 100,
  });
  await seed("haircut", shop, {
    kind: "service",
    name: "Haircut",
    durationMinutes: 30,
    priceMinor: 80000,
  });
  await seed("halal", shop, { kind: "faq", name: "Is it halal?", description: "Yes, all of it." });
  await seed("delivery", shop, {
    kind: "policy",
    name: "Delivery",
    description: "Free over Rs 1,000.",
  });
  await seed("theirs", rival, { kind: "menu_item", name: "Rival Pizza", priceMinor: 99900 });
});

after(async () => {
  for (const cid of [shop, rival]) await db.delete(clients).where(eq(clients.id, cid));
  await sql.end();
});

async function login(who: string): Promise<string> {
  const res = await app.request("/owner/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...SAME_SITE },
    body: new URLSearchParams({ email: email(who), password: PASSWORD }).toString(),
  });
  return /session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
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

const row = (key: string, clientId = shop) => tenant(clientId, (tx) => getItem(tx, id[key]!));

test("every Menu page and action needs a login", async () => {
  for (const path of ["/owner/menu", "/owner/menu/new?kind=faq", "/owner/menu/hours"]) {
    assert.equal((await app.request(path)).status, 302, path);
  }
  for (const path of [
    "/owner/menu/new?kind=faq",
    `/owner/menu/${id.biryani}/edit`,
    `/owner/menu/${id.biryani}/availability`,
    "/owner/menu/hours",
  ]) {
    assert.equal(
      (await app.request(path, { method: "POST", headers: SAME_SITE })).status,
      302,
      path,
    );
  }
});

test("the owner sees each menu item with its price, nicknames and sold-out state", async () => {
  const page = await (await get("/owner/menu", await login("owner"))).text();
  assert.match(page, /<h1>Menu and knowledge<\/h1>/);
  assert.match(page, /Chicken Biryani/);
  assert.match(page, /Rs 450/);
  assert.match(page, /Also called: biryani, murghi biryani/);
  assert.match(page, /Karahi/);
  assert.match(page, /Rs 1,200\.50/);
  assert.match(page, /Sold out/);
  assert.match(page, /Mark sold out/);
  assert.match(page, /Back in stock/);
  assert.match(page, /Add a menu item/);
  // Other kinds are on their own tabs, and so is the other business.
  assert.doesNotMatch(page, /Haircut|Is it halal|Rival Pizza/);
});

test("each tab shows its own kind of entry", async () => {
  const token = await login("owner");
  const services = await (await get("/owner/menu?kind=service", token)).text();
  assert.match(services, /Haircut/);
  assert.match(services, /30 min/);
  const faqs = await (await get("/owner/menu?kind=faq", token)).text();
  assert.match(faqs, /Is it halal\?/);
  assert.doesNotMatch(faqs, /Mark sold out/); // only things that are sold can be sold out
  const policies = await (await get("/owner/menu?kind=policy", token)).text();
  assert.match(policies, /Delivery/);
  const unknown = await (await get("/owner/menu?kind=%3Cscript%3E", token)).text();
  assert.match(unknown, /Chicken Biryani/); // falls back to the menu
  assert.doesNotMatch(unknown, /<script>/);
});

test("staff can mark things sold out, but cannot see any way to edit", async () => {
  const page = await (await get("/owner/menu", await login("staff"))).text();
  assert.match(page, /Mark sold out/);
  assert.doesNotMatch(page, /Add a menu item/);
  assert.doesNotMatch(page, />Edit</);
  assert.match(page, /Only the owner can change the menu/);
  assert.match(page, /href="\/owner\/menu"/); // in the navigation
});

test("staff are refused every editing page and action", async () => {
  const token = await login("staff");
  for (const path of [
    "/owner/menu/new?kind=faq",
    `/owner/menu/${id.biryani}/edit`,
    "/owner/menu/hours",
  ]) {
    assert.equal((await get(path, token)).status, 403, path);
  }
  const attempts: [string, Record<string, string>][] = [
    ["/owner/menu/new?kind=menu_item", { name: "Sneaky", price: "1", available: "on" }],
    [`/owner/menu/${id.biryani}/edit`, { name: "Chicken Biryani", price: "1", available: "on" }],
    ["/owner/menu/hours", { mon_open: "10:00", mon_close: "11:00" }],
  ];
  for (const [path, form] of attempts)
    assert.equal((await post(path, form, token)).status, 403, path);
  assert.equal((await row("biryani"))!.priceMinor, 45000);
});

test("marking sold out hides the item from the assistant; back in stock restores it", async () => {
  const token = await login("staff");
  const offered = () =>
    tenant(shop, async (tx) => (await searchMenu(tx, "biryani")).map((m) => m.name));
  assert.ok((await offered()).includes("Chicken Biryani"));

  const hide = await post(
    `/owner/menu/${id.biryani}/availability`,
    { kind: "menu_item", available: "false" },
    token,
  );
  assert.equal(hide.status, 303);
  assert.equal(hide.headers.get("location"), "/owner/menu?kind=menu_item&msg=hidden");
  assert.ok(!(await offered()).includes("Chicken Biryani"));
  assert.match(await (await get("/owner/menu?msg=hidden", token)).text(), /Marked as sold out/);

  const show = await post(
    `/owner/menu/${id.biryani}/availability`,
    { kind: "menu_item", available: "true" },
    token,
  );
  assert.equal(show.headers.get("location"), "/owner/menu?kind=menu_item&msg=shown");
  assert.ok((await offered()).includes("Chicken Biryani"));
});

test("availability refuses junk, non-sellable entries and other businesses' items", async () => {
  const token = await login("owner");
  const notFound = "/owner/menu?kind=menu_item&msg=not_found";
  const junk: Record<string, string>[] = [{}, { available: "maybe" }, { available: "<b>" }];
  for (const form of junk) {
    const res = await post(`/owner/menu/${id.biryani}/availability`, form, token);
    assert.equal(res.headers.get("location"), notFound);
  }
  assert.equal(
    (await post("/owner/menu/not-a-uuid/availability", { available: "false" }, token)).headers.get(
      "location",
    ),
    notFound,
  );

  // A FAQ cannot be "sold out".
  await post(`/owner/menu/${id.halal}/availability`, { kind: "faq", available: "false" }, token);
  assert.equal((await row("halal"))!.available, true);

  // Another business's item is untouchable.
  const res = await post(`/owner/menu/${id.theirs}/availability`, { available: "false" }, token);
  assert.match(res.headers.get("location")!, /not_found/);
  assert.equal((await row("theirs", rival))!.available, true);
});

test("a forged form from another website cannot change anything", async () => {
  const token = await login("owner");
  const evil = { host: "localhost", origin: "https://evil.example" };
  for (const [path, form] of [
    [`/owner/menu/${id.biryani}/availability`, { available: "false" }],
    [`/owner/menu/${id.biryani}/edit`, { name: "Chicken Biryani", price: "1", available: "on" }],
    ["/owner/menu/hours", { mon_open: "10:00", mon_close: "11:00" }],
  ] as [string, Record<string, string>][]) {
    assert.equal((await post(path, form, token, evil)).status, 403, path);
  }
  assert.equal((await row("biryani"))!.priceMinor, 45000);
});

test("the owner adds a menu item, with the price turned into paisa", async () => {
  const token = await login("owner");
  const form = await get("/owner/menu/new?kind=menu_item", token);
  assert.equal(form.status, 200);
  assert.match(await form.text(), /Add menu item/);

  const res = await post(
    "/owner/menu/new?kind=menu_item",
    {
      name: "  Seekh   Kabab ",
      price: "Rs 650.50",
      description: "Four pieces",
      aliases: "kabab, seekh",
      available: "on",
    },
    token,
  );
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/owner/menu?kind=menu_item&msg=created");

  const items = await tenant(shop, (tx) =>
    listKnowledge(tx, { kind: "menu_item", includeUnavailable: true }),
  );
  const made = items.find((i) => i.name === "Seekh Kabab")!;
  assert.equal(made.priceMinor, 65050);
  assert.equal(made.available, true);
  assert.deepEqual(made.data, { aliases: ["kabab", "seekh"] });
  assert.equal(made.clientId, shop);

  // The assistant finds it by a nickname straight away.
  const hits = await tenant(shop, (tx) => searchMenu(tx, "seekh"));
  assert.equal(hits[0]?.priceMinor, 65050);
  assert.match(
    await (await get("/owner/menu?msg=created", token)).text(),
    /Added\. The assistant will use it/,
  );
});

test("a form with mistakes comes back with the errors and everything the owner typed", async () => {
  const token = await login("owner");
  const res = await post(
    "/owner/menu/new?kind=menu_item",
    { name: "Nihari", price: "free", description: "Slow cooked", aliases: "beef stew" },
    token,
  );
  assert.equal(res.status, 422);
  const page = await res.text();
  assert.match(page, /Enter the price as a number/);
  assert.match(page, /Please fix the highlighted fields/);
  assert.match(page, /value="Nihari"/);
  assert.match(page, /value="free"/);
  assert.match(page, /Slow cooked/);
  assert.match(page, /beef stew/);
  const items = await tenant(shop, (tx) =>
    listKnowledge(tx, { kind: "menu_item", includeUnavailable: true }),
  );
  assert.ok(!items.some((i) => i.name === "Nihari")); // nothing was saved
});

test("a duplicate name is refused with a clear message", async () => {
  const res = await post(
    "/owner/menu/new?kind=menu_item",
    { name: "chicken biryani", price: "100", available: "on" },
    await login("owner"),
  );
  assert.equal(res.status, 422);
  assert.match(await res.text(), /You already have one with this name/);
});

test("services need a length, and FAQs and policies need an answer", async () => {
  const token = await login("owner");
  const service = await post(
    "/owner/menu/new?kind=service",
    { name: "Facial", price: "2000", available: "on" },
    token,
  );
  assert.equal(service.status, 422);
  assert.match(await service.text(), /length in minutes/);

  const okService = await post(
    "/owner/menu/new?kind=service",
    { name: "Facial", duration: "45", available: "on" },
    token,
  );
  assert.equal(okService.status, 303);
  const facial = (
    await tenant(shop, (tx) => listKnowledge(tx, { kind: "service", includeUnavailable: true }))
  ).find((i) => i.name === "Facial")!;
  assert.equal(facial.priceMinor, null); // priced on enquiry
  assert.equal(facial.durationMinutes, 45);

  const faq = await post(
    "/owner/menu/new?kind=faq",
    { name: "Do you deliver?", description: "" },
    token,
  );
  assert.equal(faq.status, 422);
  const okFaq = await post(
    "/owner/menu/new?kind=faq",
    { name: "Do you deliver?", description: "Yes, within 5 km." },
    token,
  );
  assert.equal(okFaq.headers.get("location"), "/owner/menu?kind=faq&msg=created");
});

test("an unknown kind is sent back to the menu instead of failing", async () => {
  const token = await login("owner");
  assert.equal(
    (await get("/owner/menu/new?kind=hours", token)).headers.get("location"),
    "/owner/menu",
  );
  assert.equal(
    (await get("/owner/menu/new?kind=junk", token)).headers.get("location"),
    "/owner/menu",
  );
  assert.equal(
    (await post("/owner/menu/new?kind=junk", { name: "x" }, token)).headers.get("location"),
    "/owner/menu",
  );
});

test("editing shows the saved values and saves the changes", async () => {
  const token = await login("owner");
  const page = await (await get(`/owner/menu/${id.biryani}/edit`, token)).text();
  assert.match(page, /Edit menu item/);
  assert.match(page, /value="Chicken Biryani"/);
  assert.match(page, /value="450"/);
  assert.match(page, /biryani, murghi biryani/);

  const res = await post(
    `/owner/menu/${id.biryani}/edit`,
    {
      name: "Chicken Biryani",
      price: "499.99",
      description: "Large plate",
      aliases: "biryani",
      available: "on",
    },
    token,
  );
  assert.equal(res.headers.get("location"), "/owner/menu?kind=menu_item&msg=updated");
  const saved = (await row("biryani"))!;
  assert.equal(saved.priceMinor, 49999);
  assert.equal(saved.description, "Large plate");
  assert.deepEqual(saved.data, { aliases: ["biryani"] });

  // The very next customer question uses the new price.
  const hit = (await tenant(shop, (tx) => searchMenu(tx, "biryani")))[0]!;
  assert.equal(hit.priceMinor, 49999);
});

test("an unticked 'available' box on an edit hides the item", async () => {
  const token = await login("owner");
  await post(
    `/owner/menu/${id.haircut}/edit`,
    { name: "Haircut", duration: "30", price: "800" },
    token,
  );
  assert.equal((await row("haircut"))!.available, false);
  await post(
    `/owner/menu/${id.haircut}/edit`,
    { name: "Haircut", duration: "30", price: "800", available: "on" },
    token,
  );
  assert.equal((await row("haircut"))!.available, true);
});

test("a bad edit changes nothing and keeps what was typed", async () => {
  const token = await login("owner");
  const before = (await row("karahi"))!;
  const res = await post(
    `/owner/menu/${id.karahi}/edit`,
    { name: "Karahi Special", price: "-4" },
    token,
  );
  assert.equal(res.status, 422);
  assert.match(await res.text(), /value="Karahi Special"/);
  const after = (await row("karahi"))!;
  assert.equal(after.name, before.name);
  assert.equal(after.priceMinor, before.priceMinor);

  const dupe = await post(
    `/owner/menu/${id.karahi}/edit`,
    { name: "CHICKEN BIRYANI", price: "10" },
    token,
  );
  assert.equal(dupe.status, 422);
  assert.match(await dupe.text(), /already have one/);
});

test("an unknown or other business's entry cannot be opened or edited", async () => {
  const token = await login("owner");
  for (const path of [
    "/owner/menu/not-a-uuid/edit",
    "/owner/menu/00000000-0000-4000-8000-000000000000/edit",
    `/owner/menu/${id.theirs}/edit`,
  ]) {
    assert.equal((await get(path, token)).status, 404, path);
    assert.equal(
      (await post(path, { name: "Hacked", price: "1", available: "on" }, token)).status,
      404,
      path,
    );
  }
  const theirs = (await row("theirs", rival))!;
  assert.equal(theirs.name, "Rival Pizza");
  assert.equal(theirs.priceMinor, 99900);
});

test("opening hours cannot be opened as a normal entry, and an hours entry has no edit page", async () => {
  const token = await login("owner");
  await post("/owner/menu/hours", { ...weekForm(), mon_open: "09:00" }, token);
  const hours = (await tenant(shop, (tx) => getHours(tx)))!;
  assert.equal((await get(`/owner/menu/${hours.id}/edit`, token)).status, 404);
});

const weekForm = (over: Record<string, string> = {}) => {
  const form: Record<string, string> = {};
  for (const d of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) {
    form[`${d}_open`] = "12:00";
    form[`${d}_close`] = "23:30";
  }
  return { ...form, ...over };
};

test("the owner saves opening hours, and the page and assistant see them", async () => {
  const token = await login("owner");
  const empty = await (await get("/owner/menu?kind=hours", await login("staff"))).text();
  assert.match(empty, /Only the owner can change the opening hours/);

  const form = await (await get("/owner/menu/hours", token)).text();
  assert.match(form, /Opening hours/);
  assert.match(form, /Monday/);

  const res = await post(
    "/owner/menu/hours",
    weekForm({ fri_open: "14:30", sun_closed: "on" }),
    token,
  );
  assert.equal(res.headers.get("location"), "/owner/menu?kind=hours&msg=hours_saved");

  const saved = (await tenant(shop, (tx) => getHours(tx)))!;
  assert.equal(
    saved.description,
    "Mon–Thu 12:00–23:30; Fri 14:30–23:30; Sat 12:00–23:30; Sun closed",
  );
  assert.deepEqual((saved.data as { week: Record<string, unknown> }).week.sun, null);
  assert.deepEqual((saved.data as { week: Record<string, unknown> }).week.fri, ["14:30", "23:30"]);

  // The assistant's own reader understands exactly what was saved.
  const read = parseWeeklyHours(saved.data)!;
  assert.deepEqual(read.fri, ["14:30", "23:30"]);
  assert.equal(read.sun, null);

  const page = await (await get("/owner/menu?kind=hours&msg=hours_saved", token)).text();
  assert.match(page, /Opening hours saved/);
  assert.match(page, /Fri 14:30–23:30/);

  // Opening the form again shows what was saved.
  const again = await (await get("/owner/menu/hours", token)).text();
  assert.match(again, /name="fri_open"\s+value="14:30"/);
  assert.match(again, /name="sun_closed"\s+checked/);
});

test("saving hours twice keeps one entry", async () => {
  const token = await login("owner");
  await post("/owner/menu/hours", weekForm({ mon_open: "08:00" }), token);
  const all = await tenant(shop, (tx) =>
    listKnowledge(tx, { kind: "hours", includeUnavailable: true }),
  );
  assert.equal(all.length, 1);
  assert.match(all[0]!.description!, /Mon 08:00–23:30/);
});

test("bad hours come back with a message per day and save nothing", async () => {
  const token = await login("owner");
  const before = (await tenant(shop, (tx) => getHours(tx)))!.description;

  const res = await post(
    "/owner/menu/hours",
    weekForm({ tue_open: "25:00", wed_close: "" }),
    token,
  );
  assert.equal(res.status, 422);
  const page = await res.text();
  assert.match(page, /Enter both times/);
  assert.match(page, /name="mon_open"\s+value="12:00"/); // what was typed is kept

  const closed: Record<string, string> = {};
  for (const d of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) closed[`${d}_closed`] = "on";
  const allClosed = await post("/owner/menu/hours", closed, token);
  assert.equal(allClosed.status, 422);
  assert.match(await allClosed.text(), /at least one day/);

  assert.equal((await tenant(shop, (tx) => getHours(tx)))!.description, before);
});

test("another business's hours are separate", async () => {
  assert.equal(await tenant(rival, (tx) => getHours(tx)), null);
  const page = await (await get("/owner/menu?kind=hours", await login("rival"))).text();
  assert.match(page, /No opening hours set/);
});

test("names, descriptions and nicknames are shown as text, never markup", async () => {
  const token = await login("owner");
  const list = await (await get("/owner/menu", token)).text();
  assert.doesNotMatch(list, /<script>steal/);
  assert.doesNotMatch(list, /<img src=x/);
  assert.match(list, /&lt;script&gt;steal\(\)&lt;\/script&gt;/);

  // A quote in a name cannot break out of the form field either.
  const form = await (await get(`/owner/menu/${id.evil}/edit`, token)).text();
  assert.doesNotMatch(form, /<script>steal/);
  assert.match(form, /value="&quot;&gt;&lt;script&gt;steal\(\)&lt;\/script&gt;"/);
});

test("customer-facing text has control characters stripped when saved", async () => {
  const token = await login("owner");
  await post(
    "/owner/menu/new?kind=faq",
    { name: "Wi\u0000fi?", description: "Yes,\u0007 free." },
    token,
  );
  const faq = (
    await tenant(shop, (tx) => listKnowledge(tx, { kind: "faq", includeUnavailable: true }))
  ).find((i) => i.name === "Wifi?");
  assert.equal(faq?.description, "Yes, free.");
});

test("a service can keep a gap after each booking, and the list and edit form show it", async () => {
  const token = await login("owner");
  const created = await post(
    "/owner/menu/new?kind=service",
    { name: "Deep tissue massage", duration: "60", buffer: "15", price: "3000", available: "on" },
    token,
  );
  assert.equal(created.status, 303);
  const saved = (
    await tenant(shop, (tx) => listKnowledge(tx, { kind: "service", includeUnavailable: true }))
  ).find((i) => i.name === "Deep tissue massage")!;
  assert.equal(saved.durationMinutes, 60);
  assert.equal(saved.bufferMinutes, 15);

  const list = await (await get("/owner/menu?kind=service", token)).text();
  assert.match(list, /60 min \+ 15 min gap after/);

  const edit = await (await get(`/owner/menu/${saved.id}/edit`, token)).text();
  assert.match(edit, /name="buffer"[^>]*value="15"|value="15"[^>]*name="buffer"/);

  // Changing it to nothing clears it.
  await post(
    `/owner/menu/${saved.id}/edit`,
    { name: "Deep tissue massage", duration: "60", buffer: "", price: "3000", available: "on" },
    token,
  );
  assert.equal((await tenant(shop, (tx) => getItem(tx, saved.id)))!.bufferMinutes, 0);
});

test("a gap that is not a number of minutes is refused and what was typed is kept", async () => {
  const token = await login("owner");
  for (const bad of ["abc", "241", "-5"]) {
    const res = await post(
      "/owner/menu/new?kind=service",
      { name: "Bad gap", duration: "30", buffer: bad, available: "on" },
      token,
    );
    assert.equal(res.status, 422, bad);
    const page = await res.text();
    assert.match(page, /Enter minutes from 0 to 240/);
    assert.match(page, /value="Bad gap"/);
  }
  const names = (
    await tenant(shop, (tx) => listKnowledge(tx, { kind: "service", includeUnavailable: true }))
  ).map((i) => i.name);
  assert.ok(!names.includes("Bad gap"));
});

test("only the service form asks for a gap", async () => {
  const token = await login("owner");
  for (const kind of ["menu_item", "faq", "policy"]) {
    const page = await (await get(`/owner/menu/new?kind=${kind}`, token)).text();
    assert.ok(!page.includes('name="buffer"'), kind);
  }
  const service = await (await get("/owner/menu/new?kind=service", token)).text();
  assert.ok(service.includes('name="buffer"'));
});

test("nothing in these tests left stray rows for the other business", async () => {
  const theirs = await db.select().from(knowledgeItems).where(eq(knowledgeItems.clientId, rival));
  assert.equal(theirs.length, 1);
  assert.equal(theirs[0]!.name, "Rival Pizza");
});
