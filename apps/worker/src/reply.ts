import type { PendingMessage } from "@app/db";

/** Most messages one AI turn looks at. A flood of spam must not turn into a huge prompt. */
export const MAX_MESSAGES_PER_TURN = 10;

type Said = Pick<PendingMessage, "type" | "body"> & { transcript?: string | null };

/**
 * What the customer actually said: typed text, the label of a button or list row they tapped,
 * or what a voice note was transcribed as. Only the latest few messages are used.
 */
export function customerWords(pending: Said[], max = MAX_MESSAGES_PER_TURN): string[] {
  return pending
    .flatMap((m) => {
      if ((m.type === "text" || m.type === "interactive") && m.body) return [m.body];
      if (m.type === "audio" && m.transcript) return [m.transcript];
      return [];
    })
    .slice(-max);
}

/**
 * Placeholder reply used until the AI engine is wired in. It receives everything the
 * customer sent since the last reply, already grouped into one turn.
 */
export function buildTestReply(pending: Said[]): string {
  const texts = customerWords(pending);
  if (texts.length > 0) return `Received: ${texts.join("\n")}`;
  return `Received your ${pending.at(-1)?.type ?? "unknown"} message.`;
}
