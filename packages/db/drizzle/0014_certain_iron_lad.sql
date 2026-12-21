CREATE TABLE "admin_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"admin_user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "admin_users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text,
	"failed_logins" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_admin_user_id_admin_users_id_fk" FOREIGN KEY ("admin_user_id") REFERENCES "public"."admin_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_sessions_admin_idx" ON "admin_sessions" USING btree ("admin_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "admin_users_email_uq" ON "admin_users" USING btree (lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "usage_events_wa_message_uq" ON "usage_events" USING btree (("metadata"->>'waMessageId')) WHERE "usage_events"."kind" = 'wa_message';
--> statement-breakpoint
-- The platform admin role. It has NO access to any table: it reads only the three aggregate views
-- below, so it can see usage, cost and health per client but never a message, customer or order.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_admin') THEN
    CREATE ROLE app_admin NOLOGIN;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO app_admin;
--> statement-breakpoint
-- Earlier migrations grant app_tenant every new table by default. Admin logins and the views of
-- every business's totals must never be reachable from inside a business's own session.
REVOKE ALL ON "admin_users", "admin_sessions" FROM app_tenant;
--> statement-breakpoint
CREATE VIEW "admin_clients" AS
SELECT c.id,
       c.name,
       c.slug,
       c.business_type,
       c.timezone,
       c.currency,
       c.status,
       c.daily_cost_ceiling_minor,
       c.created_at,
       (SELECT count(*) FROM phone_numbers p WHERE p.client_id = c.id)::int AS phone_numbers,
       COALESCE((SELECT bool_and(p.access_token_encrypted IS NOT NULL)
                   FROM phone_numbers p WHERE p.client_id = c.id), false) AS all_numbers_have_token,
       (SELECT count(*) FROM staff_users s WHERE s.client_id = c.id)::int AS staff_logins
FROM clients c;
--> statement-breakpoint
-- One row per business per calendar month (UTC): what was used and what it cost, in millionths of
-- a USD. AI cost is language model, speech and calls; WhatsApp cost is only known once a rate is set.
CREATE VIEW "monthly_usage" AS
SELECT u.client_id,
       (date_trunc('month', u.created_at AT TIME ZONE 'UTC'))::date AS month,
       COALESCE(sum(u.quantity) FILTER (WHERE u.kind = 'llm_input_tokens'), 0)::bigint AS llm_input_tokens,
       COALESCE(sum(u.quantity) FILTER (WHERE u.kind = 'llm_output_tokens'), 0)::bigint AS llm_output_tokens,
       COALESCE(sum(u.quantity) FILTER (WHERE u.kind = 'speech_seconds'), 0)::bigint AS speech_seconds,
       COALESCE(sum(u.quantity) FILTER (WHERE u.kind = 'call_minutes'), 0)::bigint AS call_minutes,
       COALESCE(sum(u.quantity) FILTER (WHERE u.kind = 'wa_message'), 0)::bigint AS wa_billable_messages,
       (count(*) FILTER (WHERE u.kind = 'wa_message' AND u.cost_micros IS NULL))::bigint AS wa_messages_unpriced,
       COALESCE(sum(u.cost_micros) FILTER (WHERE u.kind <> 'wa_message'), 0)::bigint AS ai_cost_micros,
       COALESCE(sum(u.cost_micros) FILTER (WHERE u.kind = 'wa_message'), 0)::bigint AS wa_cost_micros
FROM usage_events u
GROUP BY u.client_id, (date_trunc('month', u.created_at AT TIME ZONE 'UTC'))::date;
--> statement-breakpoint
-- Is each business working? Counts and times only, never any message content.
CREATE VIEW "client_health" AS
SELECT c.id AS client_id,
       (SELECT max(u.created_at) FROM usage_events u WHERE u.client_id = c.id) AS last_usage_at,
       (SELECT max(m.created_at) FROM messages m
          WHERE m.client_id = c.id AND m.direction = 'inbound') AS last_inbound_at,
       (SELECT count(*) FROM alerts a WHERE a.client_id = c.id AND a.resolved_at IS NULL)::int AS open_alerts,
       (SELECT count(*) FROM owner_notifications n
          WHERE n.client_id = c.id AND n.status = 'failed'
            AND n.created_at > now() - interval '24 hours')::int AS failed_owner_alerts_24h,
       (SELECT count(*) FROM messages m
          WHERE m.client_id = c.id AND m.direction = 'outbound' AND m.status = 'failed'
            AND m.created_at > now() - interval '24 hours')::int AS failed_messages_24h,
       (SELECT count(*) FROM messages m
          WHERE m.client_id = c.id AND m.direction = 'inbound'
            AND m.created_at > now() - interval '24 hours')::int AS inbound_24h,
       (SELECT count(*) FROM messages m
          WHERE m.client_id = c.id AND m.direction = 'outbound'
            AND m.created_at > now() - interval '24 hours')::int AS outbound_24h,
       (SELECT COALESCE(sum(u.cost_micros), 0) FROM usage_events u
          WHERE u.client_id = c.id AND u.kind <> 'wa_message'
            AND u.created_at > now() - interval '24 hours')::bigint AS ai_spend_24h_micros
FROM clients c;
--> statement-breakpoint
REVOKE ALL ON "admin_clients", "monthly_usage", "client_health" FROM PUBLIC, app_tenant;
--> statement-breakpoint
GRANT SELECT ON "admin_clients", "monthly_usage", "client_health" TO app_admin;
