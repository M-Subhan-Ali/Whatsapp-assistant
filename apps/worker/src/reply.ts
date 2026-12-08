import type { InboundContext } from "@app/db";

/** Placeholder reply used until the AI engine exists (Phase 3). */
export function buildTestReply(ctx: InboundContext): string {
  if (ctx.type === "text" && ctx.body) return `Received: ${ctx.body}`;
  return `Received your ${ctx.type} message.`;
}
