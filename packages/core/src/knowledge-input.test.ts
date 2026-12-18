import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanText,
  describeWeeklyHours,
  minorToInput,
  parseAliases,
  parsePriceToMinor,
  validateHoursForm,
  validateItemForm,
} from "./knowledge-input.ts";

const ok = (text: string) => {
  const r = parsePriceToMinor(text);
  assert.ok(r.ok, text);
  return r.ok ? r.minor : -1;
};

test("prices become whole paisa, exactly", () => {
  assert.equal(ok("450"), 45000);
  assert.equal(ok("450.5"), 45050);
  assert.equal(ok("450.50"), 45050);
  assert.equal(ok("19.99"), 1999); // never 1998 or 2000
  assert.equal(ok("0.07"), 7);
  assert.equal(ok("  1,250  "), 125000);
  assert.equal(ok("Rs 450"), 45000);
  assert.equal(ok("Rs. 1,250.75"), 125075);
  assert.equal(ok("PKR 99"), 9900);
  assert.equal(ok("450/-"), 45000);
});

test("prices that are not prices are refused with a helpful message", () => {
  for (const bad of ["", "abc", "12.345", "-5", "4 50", "450.", ".5", "1e3", "Rs", "٤٥٠"]) {
    const r = parsePriceToMinor(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
  const zero = parsePriceToMinor("0");
  assert.ok(!zero.ok && /above 0/.test(zero.message));
  const huge = parsePriceToMinor("2000000");
  assert.ok(!huge.ok && /too high/.test(huge.message));
});

test("paisa go back into the form as rupees", () => {
  assert.equal(minorToInput(45000), "450");
  assert.equal(minorToInput(45050), "450.50");
  assert.equal(minorToInput(1999), "19.99");
  assert.equal(minorToInput(7), "0.07");
  assert.equal(minorToInput(null), "");
  for (const minor of [1, 99, 100, 45050, 125075]) assert.equal(ok(minorToInput(minor)), minor);
});

test("nicknames are split, tidied and deduplicated", () => {
  assert.deepEqual(parseAliases("biryani, Murghi Biryani ,BIRYANI\n  chicken rice،دم بریانی"), {
    ok: true,
    aliases: ["biryani", "Murghi Biryani", "chicken rice", "دم بریانی"],
  });
  assert.deepEqual(parseAliases(""), { ok: true, aliases: [] });
  assert.deepEqual(parseAliases(undefined), { ok: true, aliases: [] });
});

test("too many or too long nicknames are refused", () => {
  const many = Array.from({ length: 11 }, (_, i) => `n${i}`).join(",");
  assert.equal(parseAliases(many).ok, false);
  assert.equal(parseAliases("x".repeat(41)).ok, false);
  assert.equal(parseAliases("x".repeat(40)).ok, true);
});

test("control characters and stray spacing are removed from text", () => {
  assert.equal(cleanText("  Chic\u0000ken \u0007  Biryani \t "), "Chicken Biryani");
  assert.equal(cleanText("a\n\n\nb", true), "a\n\nb");
  assert.equal(cleanText("line1\r\nline2", true), "line1\nline2");
  assert.equal(cleanText(undefined), "");
});

test("a menu item needs a name and a price, and takes nicknames", () => {
  const good = validateItemForm("menu_item", {
    name: "  Chicken   Biryani ",
    price: "450",
    description: "Single plate, with raita",
    aliases: "biryani, murghi biryani",
    available: "on",
  });
  assert.ok(good.ok);
  if (good.ok) {
    assert.deepEqual(good.value, {
      kind: "menu_item",
      name: "Chicken Biryani",
      description: "Single plate, with raita",
      priceMinor: 45000,
      durationMinutes: null,
      bufferMinutes: 0,
      available: true,
      data: { aliases: ["biryani", "murghi biryani"] },
    });
  }

  const bad = validateItemForm("menu_item", { name: "", price: "" });
  assert.ok(!bad.ok);
  if (!bad.ok) {
    assert.match(bad.errors.name!, /name/);
    assert.match(bad.errors.price!, /price/i);
  }
});

test("an unticked 'available' box means hidden from customers", () => {
  const r = validateItemForm("menu_item", { name: "Naan", price: "40" });
  assert.ok(r.ok && r.value.available === false);
});

test("a menu item cannot be absurdly long", () => {
  const r = validateItemForm("menu_item", {
    name: "x".repeat(81),
    price: "10",
    description: "y".repeat(301),
  });
  assert.ok(!r.ok && r.errors.name && r.errors.description);
});

test("a service needs a length in minutes, and its price is optional", () => {
  const good = validateItemForm("service", { name: "Haircut", duration: "30", price: "" });
  assert.ok(good.ok && good.value.durationMinutes === 30 && good.value.priceMinor === null);
  for (const bad of ["", "4", "601", "abc", "30.5", "-30"]) {
    const r = validateItemForm("service", { name: "Haircut", duration: bad });
    assert.ok(!r.ok && r.errors.duration, JSON.stringify(bad));
  }
  const badPrice = validateItemForm("service", { name: "Haircut", duration: "30", price: "free" });
  assert.ok(!badPrice.ok && badPrice.errors.price);
});

test("a service can keep a gap after each booking, from none up to four hours", () => {
  const book = (buffer?: string) =>
    validateItemForm("service", { name: "Haircut", duration: "30", buffer });
  const none = book(undefined);
  assert.ok(none.ok && none.value.bufferMinutes === 0);
  const blank = book("  ");
  assert.ok(blank.ok && blank.value.bufferMinutes === 0);
  const ten = book("10");
  assert.ok(ten.ok && ten.value.bufferMinutes === 10);
  const max = book("240");
  assert.ok(max.ok && max.value.bufferMinutes === 240);
  const zero = book("0");
  assert.ok(zero.ok && zero.value.bufferMinutes === 0);
  for (const bad of ["241", "-5", "abc", "10.5", "1000"]) {
    const r = book(bad);
    assert.ok(!r.ok && r.errors.buffer, JSON.stringify(bad));
  }
});

test("only services have a gap; the field is ignored for menu items and FAQs", () => {
  const item = validateItemForm("menu_item", { name: "Naan", price: "50", buffer: "30" });
  assert.ok(item.ok && item.value.bufferMinutes === 0);
  const faq = validateItemForm("faq", { name: "Q", description: "A", buffer: "abc" });
  assert.ok(faq.ok && faq.value.bufferMinutes === 0);
});

test("FAQs and policies need an answer and carry no price or nicknames", () => {
  const faq = validateItemForm("faq", { name: "Is it halal?", description: "All meat is halal." });
  assert.ok(faq.ok && faq.value.priceMinor === null && faq.value.data.aliases === undefined);
  const empty = validateItemForm("policy", { name: "Delivery", description: "  " });
  assert.ok(!empty.ok && empty.errors.description);
  const long = validateItemForm("policy", { name: "Delivery", description: "x".repeat(1001) });
  assert.ok(!long.ok && long.errors.description);
  // A price typed into a FAQ form is ignored, not stored.
  const ignored = validateItemForm("faq", { name: "Q", description: "A", price: "100" });
  assert.ok(ignored.ok && ignored.value.priceMinor === null);
});

// ---------------------------------------------------------------- hours

const week = (over: Record<string, string> = {}) => {
  const form: Record<string, string> = {};
  for (const d of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) {
    form[`${d}_open`] = "12:00";
    form[`${d}_close`] = "23:30";
  }
  return { ...form, ...over };
};

test("a full week of hours is read, with times tidied", () => {
  const r = validateHoursForm(week({ fri_open: "14:30", sun_closed: "on", mon_open: "9:05" }));
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual(r.week.mon, ["09:05", "23:30"]);
    assert.deepEqual(r.week.fri, ["14:30", "23:30"]);
    assert.equal(r.week.sun, null);
  }
});

test("a closing time of 24:00 and an overnight shift are allowed", () => {
  const r = validateHoursForm(week({ sat_close: "24:00", fri_open: "18:00", fri_close: "02:00" }));
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual(r.week.sat, ["12:00", "24:00"]);
    assert.deepEqual(r.week.fri, ["18:00", "02:00"]);
  }
});

test("bad times are refused, day by day", () => {
  const bad: [string, string][] = [
    ["mon_open", "25:00"],
    ["mon_open", "12:60"],
    ["mon_open", "noon"],
    ["mon_open", ""],
    ["mon_close", ""],
    ["mon_open", "24:00"], // only a closing time can be 24:00
  ];
  for (const [field, value] of bad) {
    const r = validateHoursForm(week({ [field]: value }));
    assert.ok(!r.ok && r.errors.mon, `${field}=${value}`);
  }
  const same = validateHoursForm(week({ tue_open: "10:00", tue_close: "10:00" }));
  assert.ok(!same.ok && /cannot be the same/.test(same.errors.tue!));
});

test("a business that is closed every day is refused", () => {
  const closed: Record<string, string> = {};
  for (const d of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) closed[`${d}_closed`] = "on";
  const r = validateHoursForm(closed);
  assert.ok(!r.ok && /at least one day/.test(r.errors.week!));
});

test("the week is described in plain words, grouping days that match", () => {
  const r = validateHoursForm(week({ fri_open: "14:30" }));
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(
      describeWeeklyHours(r.week),
      "Mon–Thu 12:00–23:30; Fri 14:30–23:30; Sat–Sun 12:00–23:30",
    );
  }
  const closedSunday = validateHoursForm(week({ sun_closed: "on" }));
  assert.ok(closedSunday.ok);
  if (closedSunday.ok) {
    assert.equal(describeWeeklyHours(closedSunday.week), "Mon–Sat 12:00–23:30; Sun closed");
  }
  assert.equal(describeWeeklyHours({ mon: ["09:00", "17:00"] }), "Mon 09:00–17:00; Tue–Sun closed");
});
