import pino, { type DestinationStream, type Logger } from "pino";

export type { Logger };

const REDACT = [
  "authorization",
  "accessToken",
  "access_token",
  "token",
  "password",
  "headers.authorization",
  "req.headers.authorization",
  "req.headers['x-hub-signature-256']",
];

/** JSON logger. Pass `service` so every line says which app wrote it. */
export function createLogger(
  opts: { service: string; level?: string },
  destination?: DestinationStream,
): Logger {
  return pino(
    {
      level: opts.level ?? "info",
      base: { service: opts.service },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: REDACT, censor: "[redacted]" },
    },
    destination,
  );
}
