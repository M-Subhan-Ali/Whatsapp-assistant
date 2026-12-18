import { test } from "node:test";
import assert from "node:assert/strict";
import { isExplicitYes } from "./confirmation.ts";
import {
  confirmationButtons,
  INTERACTIVE_LIMITS,
  interactiveToText,
  menuList,
  normalizeInteractive,
} from "./interactive.ts";

test("button labels are cut to WhatsApp's 20-character limit", () => {
  const res = normalizeInteractive({
    kind: "buttons",
    body: "Pick",
    buttons: [{ id: "a", title: "A very long button label indeed" }],
  });
  assert.ok(res.kind === "buttons" && res.buttons[0]!.title.length <= 20);
  assert.ok(res.kind === "buttons" && res.buttons[0]!.title.endsWith("…"));
});

test("more than 3 buttons, no buttons, empty body or duplicate ids are rejected", () => {
  const b = (id: string) => ({ id, title: id });
  assert.throws(
    () =>
      normalizeInteractive({ kind: "buttons", body: "x", buttons: ["a", "b", "c", "d"].map(b) }),
    /need 1 to 3/,
  );
  assert.throws(
    () => normalizeInteractive({ kind: "buttons", body: "x", buttons: [] }),
    /need 1 to 3/,
  );
  assert.throws(
    () => normalizeInteractive({ kind: "buttons", body: "  ", buttons: [b("a")] }),
    /needs a body/,
  );
  assert.throws(
    () => normalizeInteractive({ kind: "buttons", body: "x", buttons: [b("a"), b("a")] }),
    /duplicate/,
  );
});

test("a list keeps the first 10 rows and trims titles and descriptions", () => {
  const rows = Array.from({ length: 14 }, (_, i) => ({
    id: `r${i}`,
    title: `Item number ${i} with a very long name`,
    description: "d".repeat(100),
  }));
  const res = normalizeInteractive({ kind: "list", body: "Menu", buttonText: "View", rows });
  assert.ok(res.kind === "list");
  if (res.kind !== "list") return;
  assert.equal(res.rows.length, INTERACTIVE_LIMITS.rows);
  assert.ok(res.rows.every((r) => r.title.length <= 24 && r.description!.length <= 72));
});

test("a long body is trimmed to 1024 characters", () => {
  const res = normalizeInteractive({
    kind: "buttons",
    body: "x".repeat(2000),
    buttons: [{ id: "a", title: "OK" }],
  });
  assert.equal(res.body.length, 1024);
});

test("confirmation buttons exist in all three languages", () => {
  const titles = (lang: "english" | "roman_urdu" | "urdu") => {
    const m = confirmationButtons("Total Rs 1,060", lang);
    return m.kind === "buttons" ? m.buttons.map((b) => b.title) : [];
  };
  assert.deepEqual(titles("english"), ["Yes, confirm", "Change order", "Cancel"]);
  assert.deepEqual(titles("roman_urdu"), ["Haan, confirm", "Change karein", "Cancel"]);
  assert.equal(titles("urdu").length, 3);
});

test("tapping the confirm button counts as an explicit yes, the others do not", () => {
  for (const lang of ["english", "roman_urdu", "urdu"] as const) {
    const m = confirmationButtons("x", lang);
    assert.ok(m.kind === "buttons");
    if (m.kind !== "buttons") return;
    assert.equal(isExplicitYes(m.buttons[0]!.title), true, `${lang} confirm`);
    assert.equal(isExplicitYes(m.buttons[1]!.title), false, `${lang} change`);
    assert.equal(isExplicitYes(m.buttons[2]!.title), false, `${lang} cancel`);
  }
});

test("a menu list puts the price on each row", () => {
  const m = menuList(
    "Our biryani:",
    [
      { id: "1", name: "Chicken Biryani", priceMinor: 45000, description: "Single plate" },
      { id: "2", name: "Naan", priceMinor: 4000 },
    ],
    "PKR",
    "roman_urdu",
  );
  assert.ok(m.kind === "list");
  if (m.kind !== "list") return;
  assert.equal(m.buttonText, "Menu dekhein");
  assert.deepEqual(m.rows, [
    { id: "1", title: "Chicken Biryani", description: "Rs 450 · Single plate" },
    { id: "2", title: "Naan", description: "Rs 40" },
  ]);
});

test("the plain-text version numbers the options", () => {
  const text = interactiveToText(confirmationButtons("Total Rs 100", "english"));
  assert.equal(text, "Total Rs 100\n\n1. Yes, confirm\n2. Change order\n3. Cancel");
});

test("a booking summary asks to change the time, not the order, and a tapped Yes still counts as yes", () => {
  for (const lang of ["english", "roman_urdu", "urdu"] as const) {
    const booking = confirmationButtons("Haircut, Monday 10:00", lang, "booking");
    const order = confirmationButtons("Total Rs 1,060", lang);
    assert.equal(booking.kind, "buttons");
    if (booking.kind !== "buttons" || order.kind !== "buttons") return;
    assert.deepEqual(
      booking.buttons.map((b) => b.id),
      ["confirm_yes", "confirm_change", "confirm_cancel"],
    );
    // Only the middle label differs, and neither mentions the other's subject.
    assert.equal(booking.buttons[0]!.title, order.buttons[0]!.title);
    assert.notEqual(booking.buttons[1]!.title, order.buttons[1]!.title);
    assert.equal(booking.buttons[2]!.title, order.buttons[2]!.title);
  }
  const english = confirmationButtons("x", "english", "booking");
  assert.ok(english.kind === "buttons" && english.buttons[1]!.title === "Change time");
  assert.ok(english.kind === "buttons" && isExplicitYes(english.buttons[0]!.title));
});
