import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";

export type SecretBox = {
  encrypt(plain: string, aad: string): string;
  decrypt(blob: string, aad: string): string;
};

/** Accepts a 32-byte key as base64 or as 64 hex characters. */
export function parseEncryptionKey(value: string): Buffer {
  const trimmed = value.trim();
  const key = /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, "hex")
    : Buffer.from(trimmed, "base64");
  if (key.length !== 32) {
    throw new Error("ENCRYPTION_KEY must be 32 bytes (base64 or 64 hex characters)");
  }
  return key;
}

/**
 * AES-256-GCM. The result is "v1.<iv>.<tag>.<ciphertext>" (base64url). `aad` binds the
 * ciphertext to where it is stored, so a value copied to another row fails to decrypt.
 */
export function createSecretBox(keyValue: string): SecretBox {
  const key = parseEncryptionKey(keyValue);
  return {
    encrypt(plain, aad) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(aad));
      const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      const parts = [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64url"));
      return [VERSION, ...parts].join(".");
    },
    decrypt(blob, aad) {
      const [version, iv, tag, data] = blob.split(".");
      if (version !== VERSION || !iv || !tag || !data) throw new Error("unsupported secret format");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([
        decipher.update(Buffer.from(data, "base64url")),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}

export function generateEncryptionKey(): string {
  return randomBytes(32).toString("base64");
}
