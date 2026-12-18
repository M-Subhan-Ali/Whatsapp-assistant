import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HANDOFF_REASON_WORDS,
  OWNER_ALERT_TEMPLATES,
  cleanTemplateParam,
  pickAlertLanguage,
  renderAlertTemplate,
} from "./owner-alert-templates.ts";

test("the template body is filled in order, in both languages", () => {
  const en = OWNER_ALERT_TEMPLATES.new_order.en;
  assert.equal(
    renderAlertTemplate(en, ["Ali", "3", "Rs 1,200"]),
    "New order from Ali: 3 item(s), total Rs 1,200. Open your dashboard to handle it.",
  );
  const ur = renderAlertTemplate(OWNER_ALERT_TEMPLATES.handoff.ur, ["Ali", "شکایت"]);
  assert.ok(ur.includes("Ali") && ur.includes("شکایت") && !ur.includes("{{"));
});

test("every template has the right placeholders and a Meta-safe name", () => {
  for (const [kind, byLanguage] of Object.entries(OWNER_ALERT_TEMPLATES)) {
    const expected = { new_order: 3, handoff: 2, daily_summary: 4 }[kind]!;
    for (const t of Object.values(byLanguage)) {
      const found = [...t.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
      assert.deepEqual(
        found,
        Array.from({ length: expected }, (_, i) => i + 1),
        `${kind} ${t.language}`,
      );
      assert.match(t.name, /^[a-z_]+$/);
      assert.ok(
        !t.body.startsWith("{{") && !/\}\}$/.test(t.body),
        "Meta refuses a body that starts or ends with a value",
      );
    }
  }
});

test("a template has the same name in both languages", () => {
  for (const byLanguage of Object.values(OWNER_ALERT_TEMPLATES)) {
    assert.equal(byLanguage.en.name, byLanguage.ur.name);
  }
});

test("every handoff reason has words in both languages", async () => {
  for (const reason of [
    "complaint",
    "refund",
    "requested_person",
    "failed_attempts",
    "tool_error",
    "other",
  ]) {
    assert.ok(HANDOFF_REASON_WORDS[reason]?.en && HANDOFF_REASON_WORDS[reason]?.ur, reason);
  }
});

test("a value is made safe for a template", () => {
  assert.equal(cleanTemplateParam("  Ali \n\t  Khan  "), "Ali Khan");
  assert.equal(cleanTemplateParam(""), "-");
  assert.equal(cleanTemplateParam(null), "-");
  assert.equal(cleanTemplateParam("x".repeat(100)).length, 60);
});

test("only Urdu businesses get Urdu alerts", () => {
  assert.equal(pickAlertLanguage("ur"), "ur");
  assert.equal(pickAlertLanguage("en"), "en");
  assert.equal(pickAlertLanguage("pa"), "en");
  assert.equal(pickAlertLanguage(null), "en");
});
