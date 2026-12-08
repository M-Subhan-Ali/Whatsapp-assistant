import type { Logger, WhatsAppClient } from "@app/core";
import { getInboundContext, storeOutboundMessage, withTenant } from "@app/db";
import type { Db, InboundJob } from "@app/db";
import { buildTestReply } from "./reply.ts";

export type HandlerDeps = { db: Db; whatsapp: WhatsAppClient; log: Logger };

/** Handles one inbound-message job: load the message, reply, store the reply. */
export async function handleInbound(deps: HandlerDeps, job: InboundJob): Promise<void> {
  const { db, whatsapp, log } = deps;

  const ctx = await withTenant(db, job.clientId, (tx) => getInboundContext(tx, job.messageId));
  // Not found can mean the API's transaction has not committed yet: throw so the job retries.
  if (!ctx) throw new Error(`inbound message ${job.messageId} not found`);

  if (ctx.direction !== "inbound") return;
  if (ctx.conversationState === "handed_off") {
    log.info({ conversationId: ctx.conversationId }, "conversation handed off, staying silent");
    return;
  }

  const text = buildTestReply(ctx);
  const sent = await whatsapp.sendText({
    waPhoneNumberId: ctx.waPhoneNumberId,
    to: ctx.customerWaId,
    text,
  });
  await withTenant(db, job.clientId, (tx) =>
    storeOutboundMessage(tx, {
      clientId: job.clientId,
      conversationId: ctx.conversationId,
      waMessageId: sent.waMessageId,
      body: text,
    }),
  );
  log.info({ conversationId: ctx.conversationId, waMessageId: sent.waMessageId }, "reply sent");
}
