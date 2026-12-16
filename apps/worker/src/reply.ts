import type { PendingMessage } from "@app/db";

/** What the customer actually said: typed text, or the label of a button or list row they tapped. */
export function customerWords(pending: Pick<PendingMessage, "type" | "body">[]): string[] {
  return pending.flatMap((m) =>
    (m.type === "text" || m.type === "interactive") && m.body ? [m.body] : [],
  );
}

/**
 * Placeholder reply used until the AI engine is wired in. It receives everything the
 * customer sent since the last reply, already grouped into one turn.
 */
export function buildTestReply(pending: Pick<PendingMessage, "type" | "body">[]): string {
  const texts = customerWords(pending);
  if (texts.length > 0) return `Received: ${texts.join("\n")}`;
  return `Received your ${pending.at(-1)?.type ?? "unknown"} message.`;
}
