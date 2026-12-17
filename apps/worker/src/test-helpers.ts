import { eq } from "drizzle-orm";
import { clients, createDb, phoneNumbers, storeInboundMessage, withTenant } from "@app/db";
import type { InboundJob, TenantRef } from "@app/db";

export function setupTestDb(label: string) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required (run pnpm db:up and db:migrate)");
  const { db, sql } = createDb(url);
  const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let tenant: TenantRef;
  let waPhoneNumberId = "";

  return {
    db,
    run,
    get tenant() {
      return tenant;
    },
    get waPhoneNumberId() {
      return waPhoneNumberId;
    },
    async create() {
      const [c] = await db
        .insert(clients)
        .values({ name: label, slug: `${label}-${run}`, businessType: "test" })
        .returning({ id: clients.id });
      waPhoneNumberId = `wa-${label}-${run}`;
      const [p] = await db
        .insert(phoneNumbers)
        .values({ clientId: c!.id, waPhoneNumberId, displayNumber: "+920000000008" })
        .returning({ id: phoneNumbers.id });
      tenant = { clientId: c!.id, phoneNumberId: p!.id };
    },
    async destroy() {
      await db.delete(clients).where(eq(clients.id, tenant.clientId));
      await sql.end();
    },
    async seedInbound(
      id: string,
      text: string,
      from = "923007776666",
      type = "text",
      raw: Record<string, unknown> = {},
    ): Promise<InboundJob> {
      const saved = await withTenant(db, tenant.clientId, (tx) =>
        storeInboundMessage(tx, tenant, {
          waMessageId: `wamid.${run}.${id}`,
          from,
          type,
          text,
          sentAt: new Date(),
          raw,
        }),
      );
      return { clientId: tenant.clientId, ...saved! };
    },
  };
}
