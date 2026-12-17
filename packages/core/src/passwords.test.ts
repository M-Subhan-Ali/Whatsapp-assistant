import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hashPassword,
  hashSessionToken,
  newSessionToken,
  validatePassword,
  verifyAgainstNothing,
  verifyPassword,
} from "./passwords.ts";
import { can, OWNER_ONLY_ACTIONS, type Action } from "./roles.ts";

test("a hash is not the password, and the right password verifies", async () => {
  const hash = await hashPassword("correct horse battery");
  assert.ok(!hash.includes("correct horse"));
  assert.match(hash, /^scrypt\$16384\$8\$1\$/);
  assert.equal(await verifyPassword("correct horse battery", hash), true);
});

test("a wrong password does not verify", async () => {
  const hash = await hashPassword("correct horse battery");
  assert.equal(await verifyPassword("correct horse batterY", hash), false);
  assert.equal(await verifyPassword("", hash), false);
});

test("the same password gets a different hash each time (salted)", async () => {
  const a = await hashPassword("same password here");
  const b = await hashPassword("same password here");
  assert.notEqual(a, b);
  assert.equal(await verifyPassword("same password here", a), true);
  assert.equal(await verifyPassword("same password here", b), true);
});

test("look-alike characters in a password are treated the same (Unicode normalised)", async () => {
  const hash = await hashPassword("café-password-1"); // é as one character
  assert.equal(await verifyPassword("café-password-1", hash), true); // e + accent
});

test("malformed stored hashes never verify and never throw", async () => {
  for (const bad of ["", "plaintext", "scrypt$1$2", "bcrypt$x$y$z$a$b", "scrypt$x$8$1$AAAA$AAAA"]) {
    assert.equal(await verifyPassword("anything", bad), false, bad);
  }
});

test("checking an unknown account does the work of a real check and fails", async () => {
  assert.equal(await verifyAgainstNothing("whatever"), false);
});

test("password rules", () => {
  assert.equal(validatePassword("a-good-long-password"), null);
  assert.match(validatePassword("short")!, /at least 10/);
  assert.match(validatePassword("x".repeat(129))!, /at most 128/);
  assert.match(validatePassword("aaaaaaaaaaaa")!, /repetitive/);
});

test("session tokens are random, and only their hash is kept", () => {
  const a = newSessionToken();
  const b = newSessionToken();
  assert.notEqual(a.token, b.token);
  assert.ok(a.token.length >= 43); // 32 bytes, base64url
  assert.notEqual(a.hash, a.token);
  assert.equal(hashSessionToken(a.token), a.hash);
  assert.notEqual(hashSessionToken(a.token), hashSessionToken(b.token));
  assert.match(a.hash, /^[0-9a-f]{64}$/);
});

test("an owner can do everything", () => {
  const actions: Action[] = [
    "view_today",
    "view_orders",
    "update_order_status",
    "view_conversations",
    "take_over_chat",
    "resolve_handoff",
    "view_results",
    "toggle_availability",
    ...OWNER_ONLY_ACTIONS,
  ];
  for (const action of actions) assert.equal(can("owner", action), true, action);
});

test("staff handle daily work but cannot change the setup", () => {
  for (const action of [
    "view_today",
    "view_orders",
    "update_order_status",
    "view_conversations",
    "take_over_chat",
    "resolve_handoff",
    "view_results",
    "toggle_availability",
  ] as Action[]) {
    assert.equal(can("staff", action), true, action);
  }
  for (const action of OWNER_ONLY_ACTIONS) assert.equal(can("staff", action), false, action);
  assert.deepEqual([...OWNER_ONLY_ACTIONS], ["edit_menu", "edit_settings", "manage_staff"]);
});
