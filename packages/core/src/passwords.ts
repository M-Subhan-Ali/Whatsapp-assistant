import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/**
 * Owner and staff passwords. They are never stored: only a salted scrypt hash is, in the form
 * `scrypt$N$r$p$salt$hash`. scrypt is deliberately slow and memory-hungry, which makes guessing
 * a stolen hash expensive. The parameters live inside each stored hash, so they can be raised
 * later without locking anyone out.
 */

const N = 16_384;
const R = 8;
const P = 1;
const KEY_BYTES = 64;
const SALT_BYTES = 16;
const MAX_MEMORY = 64 * 1024 * 1024;

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 128;

function derive(
  password: string,
  salt: Buffer,
  params: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize("NFKC"),
      salt,
      KEY_BYTES,
      { ...params, maxmem: MAX_MEMORY },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

/** Why a password is not acceptable, or null if it is. */
export function validatePassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  }
  if (new Set(password).size < 4) return "Use a less repetitive password.";
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, { N, r: R, p: P });
  return ["scrypt", N, R, P, salt.toString("base64"), key.toString("base64")].join("$");
}

/** True only if `password` matches `stored`. Never throws: a malformed hash simply does not match. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const [scheme, n, r, p, salt, hash] = stored.split("$");
    if (scheme !== "scrypt" || !n || !r || !p || !salt || !hash) return false;
    const expected = Buffer.from(hash, "base64");
    const actual = await derive(password, Buffer.from(salt, "base64"), {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

let dummy: Promise<string> | undefined;

/**
 * Does the same work as a real check and always returns false. Used when the email is unknown,
 * so a login for a real address and a login for a made-up one take the same time and an attacker
 * cannot tell which addresses have accounts.
 */
export async function verifyAgainstNothing(password: string): Promise<false> {
  dummy ??= hashPassword("not-a-real-password");
  await verifyPassword(password, await dummy);
  return false;
}

/** A random login token for a browser cookie, and the hash that is stored in its place. */
export function newSessionToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashSessionToken(token) };
}

/**
 * Sessions are stored by hash, so reading the database does not give anyone a working login.
 * The token is already 256 random bits, so a plain SHA-256 is enough here (no salt or
 * slow hash needed, unlike a human-chosen password).
 */
export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
