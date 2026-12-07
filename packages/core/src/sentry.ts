import * as Sentry from "@sentry/node";

/** Starts Sentry. Does nothing when no DSN is set (local dev, tests). */
export function initSentry(opts: { service: string; dsn?: string; environment?: string }): boolean {
  if (!opts.dsn) return false;
  Sentry.init({
    dsn: opts.dsn,
    environment: opts.environment,
    serverName: opts.service,
  });
  return true;
}

export function captureError(err: unknown, context?: Record<string, unknown>): void {
  Sentry.captureException(err, context ? { extra: context } : undefined);
}
