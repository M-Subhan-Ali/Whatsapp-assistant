import { test } from "node:test";
import assert from "node:assert/strict";
import { detectEscalation, handoffNotice } from "./escalation.ts";

const cases: [string, ReturnType<typeof detectEscalation>][] = [
  ["I want a refund", "refund"],
  ["please give my money back", "refund"],
  ["mere paise wapis karo", "refund"],
  ["پیسے واپس چاہیے", "refund"],
  ["I have a complaint", "complaint"],
  ["meri shikayat hai", "complaint"],
  ["khana kharab tha", "complaint"],
  ["worst service ever", "complaint"],
  ["یہ دھوکہ ہے", "complaint"],
  ["I want to talk to a human", "requested_person"],
  ["can I speak to the manager", "requested_person"],
  ["owner se baat karni hai", "requested_person"],
  ["kisi se baat karwao", "requested_person"],
  ["مالک سے بات کروائیں", "requested_person"],
  ["customer care number do", "requested_person"],
  // a person request wins over the other reasons
  ["I want to speak to the owner about a refund", "requested_person"],
];

test("flags complaints, refunds and requests for a person", () => {
  for (const [text, reason] of cases) assert.equal(detectEscalation(text), reason, text);
});

test("ordinary ordering messages are left to the AI", () => {
  for (const text of [
    "biryani kitne ki hai?",
    "2 chicken karahi chahiye",
    "delivery kitni der mein hogi",
    "what are your opening hours",
    "yes",
    "ہاں جی",
    "Assalam o alaikum",
  ]) {
    assert.equal(detectEscalation(text), null, text);
  }
});

test("notice is in the customer's language", () => {
  assert.match(handoffNotice("I want a refund"), /passed your message to the owner/);
  assert.match(handoffNotice("mujhe refund chahiye bhai"), /Aap ka paigham/);
  assert.match(handoffNotice("پیسے واپس چاہیے"), /مالک تک/);
});

test("with no wording, the notice follows the business default", () => {
  assert.match(handoffNotice("👍", "en"), /passed your message/);
  assert.match(handoffNotice("👍", "ur"), /Aap ka paigham/);
});
