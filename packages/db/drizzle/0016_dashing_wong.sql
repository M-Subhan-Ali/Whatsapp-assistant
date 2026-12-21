CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" uuid,
	"actor_label" text NOT NULL,
	"client_id" uuid,
	"action" text NOT NULL,
	"subject_type" text,
	"subject_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "support_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"granted_by_staff_id" uuid,
	"granted_by_email" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "support_grants_span_chk" CHECK ("support_grants"."expires_at" > "support_grants"."created_at")
);
--> statement-breakpoint
ALTER TABLE "support_grants" ADD CONSTRAINT "support_grants_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_grants" ADD CONSTRAINT "support_grants_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_grants" ADD CONSTRAINT "support_grants_granted_by_staff_id_staff_users_id_fk" FOREIGN KEY ("granted_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_client_at_idx" ON "audit_log" USING btree ("client_id","at");--> statement-breakpoint
CREATE INDEX "support_grants_client_idx" ON "support_grants" USING btree ("client_id","created_at");
--> statement-breakpoint

-- ===================================================================================
-- Support access: how platform support can see ONE chat, only while its owner allows it.
-- ===================================================================================

-- A business sees and manages only its own grants. It can end one early (revoke) but never delete
-- the history of them.
ALTER TABLE "support_grants" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "support_grants" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON "support_grants"
  USING (client_id = nullif(current_setting('app.client_id', true), '')::uuid)
  WITH CHECK (client_id = nullif(current_setting('app.client_id', true), '')::uuid);
--> statement-breakpoint
REVOKE DELETE ON "support_grants" FROM app_tenant;
--> statement-breakpoint

-- The audit log is append-only. A business can add entries about itself and read its own, and
-- nothing else: not other businesses' entries, and no edits or deletes, by anyone.
ALTER TABLE "audit_log" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_log" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_read ON "audit_log" FOR SELECT
  USING (client_id = nullif(current_setting('app.client_id', true), '')::uuid);
--> statement-breakpoint
CREATE POLICY tenant_append ON "audit_log" FOR INSERT
  WITH CHECK (client_id = nullif(current_setting('app.client_id', true), '')::uuid);
--> statement-breakpoint
REVOKE UPDATE, DELETE ON "audit_log" FROM app_tenant;
--> statement-breakpoint
CREATE FUNCTION audit_log_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: entries cannot be changed or deleted'
    USING ERRCODE = '42501';
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_log_no_change
  BEFORE UPDATE OR DELETE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
--> statement-breakpoint

-- THE ONLY DOOR to a chat's contents for platform admins. The function checks that the grant is
-- active and writes the audit entry in the same call, so a chat cannot be read without a record,
-- and cannot be read at all unless the owner allowed it. It runs with the owner's rights (that is
-- how it can read messages the admin role cannot), so it is deliberately narrow: one grant, one
-- conversation, and the customer is shown only as the last four digits of their number.
-- A refused attempt is recorded too, and returns no rows.
CREATE FUNCTION support_read_chat(p_grant uuid, p_admin uuid, p_admin_label text)
RETURNS TABLE (
  out_kind text,
  out_business text,
  out_reason text,
  out_expires_at timestamptz,
  out_customer_hint text,
  out_direction text,
  out_type text,
  out_sent_by text,
  out_body text,
  out_transcript text,
  out_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  g support_grants%ROWTYPE;
  n int;
BEGIN
  SELECT * INTO g FROM support_grants WHERE id = p_grant;

  IF NOT FOUND THEN
    INSERT INTO audit_log (actor_type, actor_id, actor_label, action, subject_type, subject_id, detail)
    VALUES ('admin', p_admin, p_admin_label, 'support_view_denied', 'support_grant', p_grant,
            jsonb_build_object('why', 'no_such_grant'));
    RETURN;
  END IF;

  IF g.revoked_at IS NOT NULL OR g.expires_at <= now() THEN
    INSERT INTO audit_log (actor_type, actor_id, actor_label, client_id, action, subject_type, subject_id, detail)
    VALUES ('admin', p_admin, p_admin_label, g.client_id, 'support_view_denied', 'support_grant', g.id,
            jsonb_build_object('why', CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked' ELSE 'expired' END));
    RETURN;
  END IF;

  SELECT count(*) INTO n FROM messages m WHERE m.conversation_id = g.conversation_id;
  INSERT INTO audit_log (actor_type, actor_id, actor_label, client_id, action, subject_type, subject_id, detail)
  VALUES ('admin', p_admin, p_admin_label, g.client_id, 'support_chat_viewed', 'conversation', g.conversation_id,
          jsonb_build_object('grant_id', g.id, 'messages', n));

  RETURN QUERY
    SELECT 'header'::text, c.name, g.reason, g.expires_at,
           ('…' || right(cu.wa_id, 4))::text,
           NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::timestamptz
    FROM clients c
    JOIN conversations cv ON cv.id = g.conversation_id
    JOIN customers cu ON cu.id = cv.customer_id
    WHERE c.id = g.client_id;

  RETURN QUERY
    SELECT 'message'::text, NULL::text, NULL::text, NULL::timestamptz, NULL::text,
           m.direction::text, m.type, m.sent_by, m.body, m.transcript, m.created_at
    FROM messages m
    WHERE m.conversation_id = g.conversation_id
    ORDER BY m.created_at, m.id;
END
$$;
--> statement-breakpoint
-- Functions can be run by anyone by default; only the admin role may run this one.
REVOKE ALL ON FUNCTION support_read_chat(uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION support_read_chat(uuid, uuid, text) TO app_admin;
--> statement-breakpoint

-- What the admin may see WITHOUT opening a chat: which grants exist, and the audit trail. No
-- message content, and no detail beyond what happened and to whom.
CREATE VIEW "admin_support_grants" AS
SELECT g.id,
       g.client_id,
       c.name AS business_name,
       g.reason,
       g.granted_by_email,
       g.created_at,
       g.expires_at,
       g.revoked_at,
       (g.revoked_at IS NULL AND g.expires_at > now()) AS active
FROM support_grants g
JOIN clients c ON c.id = g.client_id;
--> statement-breakpoint
CREATE VIEW "admin_audit_log" AS
SELECT a.id,
       a.at,
       a.actor_type,
       a.actor_label,
       a.client_id,
       c.name AS business_name,
       a.action,
       a.subject_type,
       a.subject_id
FROM audit_log a
LEFT JOIN clients c ON c.id = a.client_id;
--> statement-breakpoint
REVOKE ALL ON "admin_support_grants", "admin_audit_log" FROM PUBLIC, app_tenant;
--> statement-breakpoint
GRANT SELECT ON "admin_support_grants", "admin_audit_log" TO app_admin;
