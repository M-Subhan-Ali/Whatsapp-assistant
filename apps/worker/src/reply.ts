import type { PendingMessage } from "@app/db";

/**
 * Placeholder reply used until the AI engine is wired in. It receives everything the
 * customer sent since the last reply, already grouped into one turn.
 */
export function buildTestReply(pending: Pick<PendingMessage, "type" | "body">[]): string {
  const texts = pending.flatMap((m) => (m.type === "text" && m.body ? [m.body] : []));
  if (texts.length > 0) return `Received: ${texts.join("\n")}`;
  return `Received your ${pending.at(-1)?.type ?? "unknown"} message.`;
}
