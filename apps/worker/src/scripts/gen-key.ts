import { generateEncryptionKey } from "@app/core";

// Prints a new random ENCRYPTION_KEY. Keep it secret and never commit it.
console.log(generateEncryptionKey());
