import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { Logger } from "@app/core";
import {
  FAILED_ATTEMPTS_LIMIT,
  handOffConversation,
  recordFailedAttempt,
  withTenant,
  type Db,
} from "@app/db";

export type HandoffToolsContext = {
  db: Db;
  clientId: string;
  conversationId: string;
  /** Called whenever a tool hands the chat to the owner, so the turn knows it still owes a notice. */
  onHandoff?: () => void;
};

const HANDOFF_NOTE =
  "Tell the customer in one short line that the owner will reply soon. Do not say anything else about the issue and do not promise refunds, compensation or timings.";

export function createHandoffTools(ctx: HandoffToolsContext) {
  const inTenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
    withTenant(ctx.db, ctx.clientId, fn);

  return {
    handoff_to_human: tool({
      description:
        "Pass the chat to the business owner. Use it for complaints, refund or money requests, when the customer asks for a person, or whenever you are unsure how to help safely. After it, the bot stops replying in this chat.",
      inputSchema: z.object({
        reason: z.enum(["complaint", "refund", "requested_person", "other"]),
        note: z
          .string()
          .max(300)
          .describe("One line for the owner: what the customer wants or is upset about"),
      }),
      execute: async ({ reason, note }) => {
        await inTenant((tx) => handOffConversation(tx, ctx.conversationId, reason, note));
        ctx.onHandoff?.();
        return { handedOff: true, instruction: HANDOFF_NOTE };
      },
    }),

    report_unclear_request: tool({
      description:
        "Call this each time you could not understand what the customer wants and must ask them to rephrase. After two in a row the chat is handed to the owner automatically.",
      inputSchema: z.object({}),
      execute: async () => {
        const result = await inTenant(async (tx) => {
          const attempts = await recordFailedAttempt(tx, ctx.conversationId);
          if (attempts >= FAILED_ATTEMPTS_LIMIT) {
            await handOffConversation(
              tx,
              ctx.conversationId,
              "failed_attempts",
              `Could not understand the customer ${attempts} times in a row`,
            );
            return { handedOff: true, attempts };
          }
          return { handedOff: false, attempts };
        });
        if (result.handedOff) ctx.onHandoff?.();
        return result.handedOff
          ? { ...result, instruction: HANDOFF_NOTE }
          : {
              ...result,
              instruction:
                "Ask the customer to rephrase, with one short example of what you can help with.",
            };
      },
    }),
  };
}

/**
 * If a tool crashes (database error, bug), hand the chat to the owner instead of letting the
 * bot carry on blind. The model gets a message telling it to apologise briefly.
 */
export function withToolErrorHandoff<T extends ToolSet>(
  tools: T,
  ctx: HandoffToolsContext & { log: Logger },
): T {
  const wrapped: ToolSet = {};
  for (const [name, def] of Object.entries(tools)) {
    const original = def.execute;
    if (!original) {
      wrapped[name] = def;
      continue;
    }
    wrapped[name] = {
      ...def,
      execute: async (input: unknown, options: never) => {
        try {
          return await original(input as never, options);
        } catch (error) {
          ctx.log.error({ err: error, tool: name }, "tool failed, handing off");
          const note = `Tool "${name}" failed: ${error instanceof Error ? error.message : String(error)}`;
          await withTenant(ctx.db, ctx.clientId, (tx) =>
            handOffConversation(tx, ctx.conversationId, "tool_error", note),
          );
          ctx.onHandoff?.();
          return { ok: false, handedOff: true, error: "internal error", instruction: HANDOFF_NOTE };
        }
      },
    } as ToolSet[string];
  }
  return wrapped as T;
}
