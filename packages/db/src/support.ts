import { and, desc, eq, gt, isNull, like, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { auditLog, conversations, supportGrants } from "./schema.ts";
import type { Tx } from "./tenant.ts";

/**
 * Letting platform support see one chat, only while its owner allows it, with a record of every
 * look. Two sides:
 *  - the BUSINESS side (inside withTenant): the owner grants access to one chat for a limited
 *    time, can end it early, and can read the log of what happened;
 *  - the ADMIN side (inside withAdmin): support can list what is open and read a granted chat,
 *    but only through the support_read_chat database function, which checks the grant and writes
 *    the audit entry itself. See migration 0016.
 */

/** The longest a grant can last, whatever is asked for. */
export const MAX_SUPPORT_GRANT_HOURS = 72;

export type AuditEntry = {
  actorType: "admin" | "staff";
  actorId: string | null;
  actorLabel: string;
  clientId: string | null;
  action: string;
  subjectType?: string;
  subjectId?: string;
  detail?: Record<string, unknown>;
};

/** Adds an entry to the audit log. Works on the plain database, or inside withTenant for that business. */
export async function recordAudit(writer: Pick<Db, "insert">, entry: AuditEntry): Promise<void> {
  await writer.insert(auditLog).values({
    actorType: entry.actorType,
    actorId: entry.actorId,
    actorLabel: entry.actorLabel,
    clientId: entry.clientId,
    action: entry.action,
    subjectType: entry.subjectType ?? null,
    subjectId: entry.subjectId ?? null,
    detail: entry.detail ?? {},
  });
}

// ---------------------------------------------------------------- the business side

export type SupportGrant = {
  id: string;
  conversationId: string;
  grantedByEmail: string;
  reason: string | null;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
};

export type GrantResult =
  | { ok: true; grantId: string; expiresAt: Date; alreadyGranted: boolean }
  | { ok: false; error: "chat_not_found" | "bad_duration" };

/**
 * Lets support see ONE chat for `hours` (1 to 72). If support already has access to that chat, the
 * existing grant is returned and nothing changes. Call inside withTenant; the chat must be this
 * business's own.
 */
export async function createSupportGrant(
  tx: Tx,
  input: {
    clientId: string;
    conversationId: string;
    staffId: string;
    staffEmail: string;
    reason?: string | null;
    hours: number;
  },
): Promise<GrantResult> {
  if (!Number.isInteger(input.hours) || input.hours < 1 || input.hours > MAX_SUPPORT_GRANT_HOURS) {
    return { ok: false, error: "bad_duration" };
  }
  const [chat] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.id, input.conversationId));
  if (!chat) return { ok: false, error: "chat_not_found" };

  const [existing] = await tx
    .select({ id: supportGrants.id, expiresAt: supportGrants.expiresAt })
    .from(supportGrants)
    .where(
      and(
        eq(supportGrants.conversationId, input.conversationId),
        isNull(supportGrants.revokedAt),
        gt(supportGrants.expiresAt, sql`now()`),
      ),
    )
    .limit(1);
  if (existing) {
    return { ok: true, grantId: existing.id, expiresAt: existing.expiresAt, alreadyGranted: true };
  }

  const [row] = await tx
    .insert(supportGrants)
    .values({
      clientId: input.clientId,
      conversationId: input.conversationId,
      grantedByStaffId: input.staffId,
      grantedByEmail: input.staffEmail,
      reason: input.reason?.trim().slice(0, 300) || null,
      expiresAt: sql`now() + make_interval(hours => ${input.hours})`,
    })
    .returning({ id: supportGrants.id, expiresAt: supportGrants.expiresAt });
  await recordAudit(tx, {
    actorType: "staff",
    actorId: input.staffId,
    actorLabel: input.staffEmail,
    clientId: input.clientId,
    action: "support_grant_created",
    subjectType: "conversation",
    subjectId: input.conversationId,
    detail: { grant_id: row!.id, hours: input.hours },
  });
  return { ok: true, grantId: row!.id, expiresAt: row!.expiresAt, alreadyGranted: false };
}

/** Ends support's access early. Returns false if the grant was already over (or is not this business's). */
export async function revokeSupportGrant(
  tx: Tx,
  input: { clientId: string; grantId: string; staffId: string; staffEmail: string },
): Promise<boolean> {
  const [row] = await tx
    .update(supportGrants)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(supportGrants.id, input.grantId),
        isNull(supportGrants.revokedAt),
        gt(supportGrants.expiresAt, sql`now()`),
      ),
    )
    .returning({ id: supportGrants.id, conversationId: supportGrants.conversationId });
  if (!row) return false;
  await recordAudit(tx, {
    actorType: "staff",
    actorId: input.staffId,
    actorLabel: input.staffEmail,
    clientId: input.clientId,
    action: "support_grant_revoked",
    subjectType: "conversation",
    subjectId: row.conversationId,
    detail: { grant_id: row.id },
  });
  return true;
}

/** Support's current access to one chat, if any. */
export async function getActiveSupportGrant(
  tx: Tx,
  conversationId: string,
): Promise<SupportGrant | null> {
  const [row] = await tx
    .select({
      id: supportGrants.id,
      conversationId: supportGrants.conversationId,
      grantedByEmail: supportGrants.grantedByEmail,
      reason: supportGrants.reason,
      createdAt: supportGrants.createdAt,
      expiresAt: supportGrants.expiresAt,
      revokedAt: supportGrants.revokedAt,
    })
    .from(supportGrants)
    .where(
      and(
        eq(supportGrants.conversationId, conversationId),
        isNull(supportGrants.revokedAt),
        gt(supportGrants.expiresAt, sql`now()`),
      ),
    )
    .orderBy(desc(supportGrants.createdAt))
    .limit(1);
  return row ?? null;
}

export type SupportActivity = {
  id: string;
  at: Date;
  actorType: string;
  actorLabel: string;
  action: string;
  subjectId: string | null;
  detail: Record<string, unknown>;
};

/** What has happened with support access to this business, newest first. */
export async function listSupportActivity(tx: Tx, limit = 50): Promise<SupportActivity[]> {
  const rows = await tx
    .select({
      id: auditLog.id,
      at: auditLog.at,
      actorType: auditLog.actorType,
      actorLabel: auditLog.actorLabel,
      action: auditLog.action,
      subjectId: auditLog.subjectId,
      detail: auditLog.detail,
    })
    .from(auditLog)
    .where(like(auditLog.action, "support_%"))
    .orderBy(desc(auditLog.at), desc(auditLog.id))
    .limit(limit);
  return rows.map((r) => ({ ...r, detail: (r.detail ?? {}) as Record<string, unknown> }));
}

// ---------------------------------------------------------------- the admin side

export type AdminSupportGrant = {
  id: string;
  clientId: string;
  businessName: string;
  reason: string | null;
  grantedByEmail: string;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  active: boolean;
};

/** Every grant, active ones first, then the most recent. Says what exists, never what is in a chat. */
export async function listAdminSupportGrants(tx: Tx, limit = 50): Promise<AdminSupportGrant[]> {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    select * from admin_support_grants
    order by active desc, created_at desc
    limit ${limit}
  `);
  return rows.map((r) => ({
    id: r.id as string,
    clientId: r.client_id as string,
    businessName: r.business_name as string,
    reason: (r.reason as string | null) ?? null,
    grantedByEmail: r.granted_by_email as string,
    createdAt: new Date(r.created_at as string),
    expiresAt: new Date(r.expires_at as string),
    revokedAt: r.revoked_at ? new Date(r.revoked_at as string) : null,
    active: r.active === true,
  }));
}

export type AdminAuditEntry = {
  id: string;
  at: Date;
  actorType: string;
  actorLabel: string;
  businessName: string | null;
  action: string;
};

/** The audit trail across all businesses, newest first. Who did what, never the content. */
export async function listAdminAuditLog(tx: Tx, limit = 50): Promise<AdminAuditEntry[]> {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    select * from admin_audit_log order by at desc, id desc limit ${limit}
  `);
  return rows.map((r) => ({
    id: r.id as string,
    at: new Date(r.at as string),
    actorType: r.actor_type as string,
    actorLabel: r.actor_label as string,
    businessName: (r.business_name as string | null) ?? null,
    action: r.action as string,
  }));
}

export type SupportChat = {
  business: string;
  reason: string | null;
  expiresAt: Date;
  /** The customer as the last four digits of their number only. */
  customerHint: string;
  messages: {
    direction: "inbound" | "outbound";
    type: string;
    sentBy: string | null;
    text: string;
    at: Date;
  }[];
};

/**
 * Reads a granted chat for support. The database function checks the grant (not revoked, not
 * expired) and records the look in the audit log before returning anything; a refused attempt is
 * recorded too. Returns null when access is not available. Call inside withAdmin.
 */
export async function readChatForSupport(
  tx: Tx,
  input: { grantId: string; adminId: string; adminLabel: string },
): Promise<SupportChat | null> {
  const rows = await tx.execute<Record<string, unknown>>(
    sql`select * from support_read_chat(${input.grantId}::uuid, ${input.adminId}::uuid, ${input.adminLabel})`,
  );
  const header = rows.find((r) => r.out_kind === "header");
  if (!header) return null;
  return {
    business: header.out_business as string,
    reason: (header.out_reason as string | null) ?? null,
    expiresAt: new Date(header.out_expires_at as string),
    customerHint: header.out_customer_hint as string,
    messages: rows
      .filter((r) => r.out_kind === "message")
      .map((r) => ({
        direction: r.out_direction as "inbound" | "outbound",
        type: r.out_type as string,
        sentBy: (r.out_sent_by as string | null) ?? null,
        // A voice note has no text of its own: what was heard is shown instead.
        text: ((r.out_body as string | null) ??
          (r.out_transcript as string | null) ??
          "") as string,
        at: new Date(r.out_at as string),
      })),
  };
}
