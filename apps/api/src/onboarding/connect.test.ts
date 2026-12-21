import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import {
  FakeMetaOnboardingClient,
  FakeWhatsAppClient,
  WhatsAppSendError,
  createLogger,
  createSecretBox,
  generateEncryptionKey,
  type OnboardingStep,
  type WhatsAppClient,
} from "@app/core";
import {
  clients,
  createDb,
  getConnectionSecrets,
  listPhoneConnections,
  phoneNumbers,
  withTenant,
} from "@app/db";
import { connectWhatsApp, resumeConnection, TEST_TEMPLATE, type ConnectDeps } from "./connect.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");

const { db, sql } = createDb(url);
const run = Date.now().toString(36);
const log = createLogger({ service: "test", level: "silent" });
const box = createSecretBox(generateEncryptionKey());
let a: string;
let b: string;
let n = 0;

before(async () => {
  const rows = await db
    .insert(clients)
    .values([
      { name: "ConnA", slug: `conn-a-${run}`, businessType: "test" },
      { name: "ConnB", slug: `conn-b-${run}`, businessType: "test" },
    ])
    .returning({ id: clients.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
});
after(async () => {
  for (const id of [a, b]) await db.delete(clients).where(eq(clients.id, id));
  await sql.end();
});

/** A WhatsApp number id nobody has used, like the ones Meta hands out. */
const numberId = () => `1${Date.now()}${(n += 1)}`.slice(0, 15).padEnd(12, "0");
const wabaId = "9988776655";

function setup(
  over: { failAt?: { step: OnboardingStep; status: number }; whatsapp?: WhatsAppClient } = {},
) {
  const meta = new FakeMetaOnboardingClient({ failAt: over.failAt });
  const whatsapp = new FakeWhatsAppClient();
  const deps: ConnectDeps = {
    db,
    meta,
    whatsapp: over.whatsapp ?? whatsapp,
    secretBox: box,
    log,
    newPin: () => "482910",
  };
  return { deps, meta, whatsapp };
}
const rowFor = async (waPhoneNumberId: string) =>
  (
    await db.select().from(phoneNumbers).where(eq(phoneNumbers.waPhoneNumberId, waPhoneNumberId))
  )[0];
const steps = (meta: FakeMetaOnboardingClient) => meta.calls.map((c) => c.step);

test("a business connects its number: token swapped, number read, app subscribed, number registered", async () => {
  const id = numberId();
  const { deps, meta, whatsapp } = setup();
  const res = await connectWhatsApp(deps, {
    clientId: a,
    code: "one-time-code",
    wabaId,
    phoneNumberId: id,
    testRecipient: "+92 300 7654321",
  });

  assert.ok(res.ok);
  assert.equal(res.ok && res.displayNumber, "+92 300 1234567");
  assert.deepEqual(steps(meta), [
    "exchange_code",
    "number_details",
    "subscribe_app",
    "register_number",
  ]);
  assert.deepEqual(meta.calls[2]!.input, { wabaId });
  assert.deepEqual(meta.calls[3]!.input, { phoneNumberId: id, pin: "482910" });

  const row = (await rowFor(id))!;
  assert.deepEqual(
    [row.clientId, row.wabaId, row.displayNumber, row.connectionStatus],
    [a, wabaId, "+92 300 1234567", "connected"],
  );
  assert.equal(row.connectionDetail, null);
  // The token and PIN are stored encrypted, and only decrypt for this number.
  assert.ok(!row.accessTokenEncrypted!.includes("fake-token"));
  assert.equal(box.decrypt(row.accessTokenEncrypted!, id), "fake-token-for-one-time-code");
  assert.equal(box.decrypt(row.registrationPinEncrypted!, `${id}:pin`), "482910");
  assert.throws(() => box.decrypt(row.accessTokenEncrypted!, "someone-elses-number"));

  // A sample message went to the owner's number, sent as this business.
  assert.equal(res.ok && res.testMessage, "sent");
  assert.deepEqual(
    whatsapp.sentTemplates.map((t) => [t.to, t.name, t.language, t.waPhoneNumberId, t.accessToken]),
    [
      [
        "923007654321",
        TEST_TEMPLATE.name,
        TEST_TEMPLATE.language,
        id,
        "fake-token-for-one-time-code",
      ],
    ],
  );
});

test("without a number to test with, no sample message is sent and nothing fails", async () => {
  const { deps, whatsapp } = setup();
  const res = await connectWhatsApp(deps, {
    clientId: a,
    code: "c",
    wabaId,
    phoneNumberId: numberId(),
  });
  assert.ok(res.ok && res.testMessage === "skipped");
  assert.equal(whatsapp.sentTemplates.length, 0);
});

test("if only the sample message fails, the number is still connected", async () => {
  const failing: WhatsAppClient = {
    sendText: async () => ({ waMessageId: "x" }),
    sendInteractive: async () => ({ waMessageId: "x" }),
    sendTemplate: async () => {
      throw new WhatsAppSendError("template not approved", 400);
    },
    downloadMedia: async () => {
      throw new Error("not used");
    },
  };
  const id = numberId();
  const { deps } = setup({ whatsapp: failing });
  const res = await connectWhatsApp(deps, {
    clientId: a,
    code: "c",
    wabaId,
    phoneNumberId: id,
    testRecipient: "923001112222",
  });
  assert.ok(res.ok && res.testMessage === "failed");
  assert.equal((await rowFor(id))!.connectionStatus, "connected");
});

test("what the pop-up returned is checked before anything is sent to Meta", async () => {
  for (const bad of [
    { code: "", wabaId, phoneNumberId: numberId() },
    { code: "c".repeat(513), wabaId, phoneNumberId: numberId() },
    { code: "c", wabaId: "abc", phoneNumberId: numberId() },
    { code: "c", wabaId, phoneNumberId: "../../etc" },
    { code: "c", wabaId: "123", phoneNumberId: numberId() },
    { code: "c", wabaId, phoneNumberId: "1".repeat(31) },
  ]) {
    const { deps, meta } = setup();
    const res = await connectWhatsApp(deps, { clientId: a, ...bad });
    assert.ok(!res.ok, JSON.stringify(bad));
    assert.equal(meta.calls.length, 0, JSON.stringify(bad));
  }
});

test("a number that belongs to another business is refused, and Meta is not even asked", async () => {
  const id = numberId();
  assert.ok(
    (await connectWhatsApp(setup().deps, { clientId: b, code: "c", wabaId, phoneNumberId: id })).ok,
  );

  const { deps, meta } = setup();
  const res = await connectWhatsApp(deps, { clientId: a, code: "c2", wabaId, phoneNumberId: id });
  assert.ok(!res.ok && /already connected to another business/.test(res.message));
  assert.equal(meta.calls.length, 0);
  assert.equal((await rowFor(id))!.clientId, b, "still theirs");
});

test("if Meta refuses the sign-in, nothing is saved and the owner is told in plain words", async () => {
  const id = numberId();
  const { deps } = setup({ failAt: { step: "exchange_code", status: 400 } });
  const res = await connectWhatsApp(deps, {
    clientId: a,
    code: "CODE-8841-DO-NOT-ECHO",
    wabaId,
    phoneNumberId: id,
  });
  assert.ok(!res.ok);
  if (res.ok) return;
  assert.equal(res.retryable, false);
  assert.match(res.message, /start the connection again/);
  assert.equal(res.connectionId, undefined);
  assert.equal(await rowFor(id), undefined, "nothing saved");
  assert.ok(!JSON.stringify(res).includes("CODE-8841-DO-NOT-ECHO"), "the code is not echoed back");
});

test("when Meta is busy the owner is told to try again, and it is marked as worth retrying", async () => {
  const { deps } = setup({ failAt: { step: "number_details", status: 503 } });
  const res = await connectWhatsApp(deps, {
    clientId: a,
    code: "c",
    wabaId,
    phoneNumberId: numberId(),
  });
  assert.ok(!res.ok && res.retryable && /try again in a minute/.test(res.message));
});

for (const step of ["subscribe_app", "register_number"] as const) {
  test(`if Meta stops at "${step}", the token is kept and the step can be retried without a new code`, async () => {
    const id = numberId();
    const first = setup({ failAt: { step, status: 500 } });
    const res = await connectWhatsApp(first.deps, {
      clientId: a,
      code: "single-use-code",
      wabaId,
      phoneNumberId: id,
      testRecipient: "923001112222",
    });
    assert.ok(!res.ok && res.retryable && res.connectionId);
    const saved = (await rowFor(id))!;
    assert.equal(saved.connectionStatus, "failed");
    assert.ok(saved.connectionDetail?.startsWith(step));
    assert.equal(first.whatsapp.sentTemplates.length, 0, "no sample message after a failure");
    assert.ok(!JSON.stringify(res).includes("single-use-code"));

    // Meta recovers. Retrying needs no new code and uses the PIN chosen the first time.
    const second = setup();
    const again = await resumeConnection(second.deps, {
      clientId: a,
      connectionId: res.connectionId!,
      testRecipient: "923001112222",
    });
    assert.ok(again.ok && again.testMessage === "sent");
    assert.deepEqual(steps(second.meta), ["subscribe_app", "register_number"], "no code exchange");
    assert.equal(second.meta.calls[1]!.input.pin, "482910");
    const done = (await rowFor(id))!;
    assert.deepEqual([done.connectionStatus, done.connectionDetail], ["connected", null]);
    assert.equal(second.whatsapp.sentTemplates[0]!.accessToken, "fake-token-for-single-use-code");
  });
}

test("a retry that fails again stays failed, with the new reason", async () => {
  const id = numberId();
  const first = setup({ failAt: { step: "register_number", status: 500 } });
  const res = await connectWhatsApp(first.deps, {
    clientId: a,
    code: "c",
    wabaId,
    phoneNumberId: id,
  });
  assert.ok(!res.ok && res.connectionId);
  const second = setup({ failAt: { step: "subscribe_app", status: 403 } });
  const again = await resumeConnection(second.deps, {
    clientId: a,
    connectionId: res.connectionId!,
  });
  assert.ok(!again.ok && !again.retryable);
  const row = (await rowFor(id))!;
  assert.equal(row.connectionStatus, "failed");
  assert.ok(row.connectionDetail?.startsWith("subscribe_app"));
});

test("connecting the same number again updates it instead of adding a second", async () => {
  const id = numberId();
  await connectWhatsApp(setup().deps, { clientId: a, code: "first", wabaId, phoneNumberId: id });
  const again = await connectWhatsApp(setup().deps, {
    clientId: a,
    code: "second",
    wabaId,
    phoneNumberId: id,
  });
  assert.ok(again.ok);
  const rows = await db.select().from(phoneNumbers).where(eq(phoneNumbers.waPhoneNumberId, id));
  assert.equal(rows.length, 1);
  assert.equal(box.decrypt(rows[0]!.accessTokenEncrypted!, id), "fake-token-for-second");
});

test("a retry cannot be run on another business's connection, or on one that does not exist", async () => {
  const id = numberId();
  const made = await connectWhatsApp(
    setup({ failAt: { step: "register_number", status: 500 } }).deps,
    {
      clientId: a,
      code: "c",
      wabaId,
      phoneNumberId: id,
    },
  );
  assert.ok(!made.ok && made.connectionId);

  const { deps, meta } = setup();
  const other = await resumeConnection(deps, { clientId: b, connectionId: made.connectionId! });
  assert.ok(!other.ok && /cannot be retried/.test(other.message));
  const missing = await resumeConnection(deps, { clientId: a, connectionId: crypto.randomUUID() });
  assert.ok(!missing.ok);
  assert.equal(meta.calls.length, 0);
});

test("a saved connection that cannot be decrypted is reported, not crashed on", async () => {
  const id = numberId();
  const made = await connectWhatsApp(
    setup({ failAt: { step: "register_number", status: 500 } }).deps,
    {
      clientId: a,
      code: "c",
      wabaId,
      phoneNumberId: id,
    },
  );
  assert.ok(!made.ok && made.connectionId);
  const { deps, meta } = setup();
  const wrongKey = { ...deps, secretBox: createSecretBox(generateEncryptionKey()) };
  const res = await resumeConnection(wrongKey, { clientId: a, connectionId: made.connectionId! });
  assert.ok(!res.ok && /cannot be read/.test(res.message));
  assert.equal(meta.calls.length, 0);
});

test("listing a business's numbers never includes the token or the PIN", async () => {
  const id = numberId();
  await connectWhatsApp(setup().deps, { clientId: a, code: "c", wabaId, phoneNumberId: id });
  const list = await withTenant(db, a, (tx) => listPhoneConnections(tx));
  const mine = list.find((x) => x.waPhoneNumberId === id)!;
  assert.deepEqual([mine.status, mine.hasToken], ["connected", true]);
  const text = JSON.stringify(list);
  assert.ok(
    !text.includes("fake-token") &&
      !/\.[A-Za-z0-9_-]{16,}/.test(text.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "")),
  );
  // Another business sees none of them.
  const theirs = await withTenant(db, b, (tx) => listPhoneConnections(tx));
  assert.ok(!theirs.some((x) => x.waPhoneNumberId === id));
  assert.equal(await withTenant(db, b, (tx) => getConnectionSecrets(tx, mine.id)), null);
});
