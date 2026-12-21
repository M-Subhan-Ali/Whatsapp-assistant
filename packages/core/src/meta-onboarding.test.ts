import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CloudApiMetaOnboardingClient,
  FakeMetaOnboardingClient,
  MetaOnboardingError,
  generateRegistrationPin,
} from "./meta-onboarding.ts";

type Seen = { url: string; init: RequestInit };
function client(respond: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const meta = new CloudApiMetaOnboardingClient({
    appId: "APP123",
    appSecret: "the-app-secret",
    fetchFn: async (url, init) => {
      const call = { url, init };
      seen.push(call);
      return respond(call);
    },
  });
  return { meta, seen };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const headers = (s: Seen) => s.init.headers as Record<string, string>;

test("the one-time code is swapped for a token with the app's id and secret", async () => {
  const { meta, seen } = client(() => json({ access_token: "EAAG-token" }));
  assert.deepEqual(await meta.exchangeCode("code-1"), { accessToken: "EAAG-token" });
  const url = new URL(seen[0]!.url);
  assert.equal(url.origin + url.pathname, "https://graph.facebook.com/v21.0/oauth/access_token");
  assert.equal(url.searchParams.get("client_id"), "APP123");
  assert.equal(url.searchParams.get("client_secret"), "the-app-secret");
  assert.equal(url.searchParams.get("code"), "code-1");
  assert.equal(seen[0]!.init.method, "GET");
});

test("the number's display form is read with the business's own token", async () => {
  const { meta, seen } = client(() =>
    json({ display_phone_number: "+92 300 1234567", verified_name: "Glow Salon" }),
  );
  const out = await meta.getNumberDetails({ phoneNumberId: "111222", accessToken: "tok" });
  assert.deepEqual(out, { displayNumber: "+92 300 1234567", verifiedName: "Glow Salon" });
  assert.match(seen[0]!.url, /\/v21\.0\/111222\?fields=display_phone_number%2Cverified_name$/);
  assert.equal(headers(seen[0]!).authorization, "Bearer tok");
});

test("the app is subscribed to the business's WhatsApp account", async () => {
  const { meta, seen } = client(() => json({ success: true }));
  await meta.subscribeApp({ wabaId: "9988", accessToken: "tok" });
  assert.equal(seen[0]!.url, "https://graph.facebook.com/v21.0/9988/subscribed_apps");
  assert.equal(seen[0]!.init.method, "POST");
  assert.equal(headers(seen[0]!).authorization, "Bearer tok");
});

test("the number is registered with the PIN, in Meta's format", async () => {
  const { meta, seen } = client(() => json({ success: true }));
  await meta.registerNumber({ phoneNumberId: "111222", pin: "123456", accessToken: "tok" });
  assert.equal(seen[0]!.url, "https://graph.facebook.com/v21.0/111222/register");
  assert.deepEqual(JSON.parse(seen[0]!.init.body as string), {
    messaging_product: "whatsapp",
    pin: "123456",
  });
});

test("an id cannot change the path it is sent to", async () => {
  const { meta, seen } = client(() => json({ display_phone_number: "+1" }));
  await meta.getNumberDetails({ phoneNumberId: "../../me/accounts", accessToken: "t" });
  assert.ok(!seen[0]!.url.includes("/../"), seen[0]!.url);
  assert.match(seen[0]!.url, /%2E%2E|%2e%2e|\.\.%2F|%2F/i);
});

test("a refusal names the step and status, and never carries a token or the secret", async () => {
  const { meta } = client(() => json({ error: { message: "secret detail EAAG-token" } }, 400));
  await assert.rejects(meta.exchangeCode("c"), (err: unknown) => {
    assert.ok(err instanceof MetaOnboardingError);
    assert.deepEqual([err.step, err.status, err.retryable], ["exchange_code", 400, false]);
    assert.ok(!err.message.includes("EAAG-token"));
    assert.ok(!err.message.includes("the-app-secret"));
    return true;
  });
});

test("rate limits, outages and no answer at all are worth retrying; other refusals are not", async () => {
  for (const [status, retry] of [
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [401, false],
    [403, false],
  ] as const) {
    const { meta } = client(() => json({}, status));
    await assert.rejects(meta.subscribeApp({ wabaId: "1", accessToken: "t" }), (err: unknown) => {
      assert.equal((err as MetaOnboardingError).retryable, retry, String(status));
      return true;
    });
  }
  const down = new CloudApiMetaOnboardingClient({
    appId: "a",
    appSecret: "s",
    fetchFn: async () => {
      throw new Error("ECONNRESET");
    },
  });
  await assert.rejects(
    down.registerNumber({ phoneNumberId: "1", pin: "123456", accessToken: "t" }),
    (err: unknown) => {
      const e = err as MetaOnboardingError;
      assert.deepEqual([e.step, e.status, e.retryable], ["register_number", 0, true]);
      return true;
    },
  );
});

test("an answer missing the token or the number is an error, not a silent blank", async () => {
  await assert.rejects(client(() => json({})).meta.exchangeCode("c"), /access token/);
  await assert.rejects(
    client(() => json({})).meta.getNumberDetails({ phoneNumberId: "1", accessToken: "t" }),
    /the number/,
  );
});

test("the stand-in records what it was asked and can fail one step", async () => {
  const fake = new FakeMetaOnboardingClient({ failAt: { step: "subscribe_app", status: 500 } });
  const { accessToken } = await fake.exchangeCode("abc");
  assert.equal(accessToken, "fake-token-for-abc");
  await fake.getNumberDetails({ phoneNumberId: "1", accessToken });
  await assert.rejects(fake.subscribeApp({ wabaId: "2", accessToken }), MetaOnboardingError);
  assert.deepEqual(
    fake.calls.map((c) => c.step),
    ["exchange_code", "number_details", "subscribe_app"],
  );
});

test("a registration PIN is always six digits", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const pin = generateRegistrationPin();
    assert.match(pin, /^\d{6}$/);
    seen.add(pin);
  }
  assert.ok(seen.size > 150, "they are not all the same");
});
