const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * WhatsApp only allows free-form messages within 24 hours of the customer's last
 * message. After that only approved templates can be sent.
 */
export function isWithinServiceWindow(lastInboundAt: Date | null, now: Date = new Date()): boolean {
  if (!lastInboundAt) return false;
  const age = now.getTime() - lastInboundAt.getTime();
  return age >= 0 && age < WINDOW_MS;
}
