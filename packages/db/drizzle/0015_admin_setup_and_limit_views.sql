-- Two additions to what the platform admin can see. Both are aggregates: counts, yes/no answers
-- and times, never anything a customer or owner wrote.

-- 1. client_health gains today's AI spend and the daily limit, so the admin can see a business
--    nearing its limit as it happens. "Today" starts at midnight in the business's own timezone,
--    the same day the limit itself resets on. New columns go at the end, as CREATE OR REPLACE VIEW
--    requires; the view's grants stay as they were.
CREATE OR REPLACE VIEW "client_health" AS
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
            AND u.created_at > now() - interval '24 hours')::bigint AS ai_spend_24h_micros,
       (SELECT COALESCE(sum(u.cost_micros), 0) FROM usage_events u
          WHERE u.client_id = c.id AND u.kind <> 'wa_message'
            AND u.created_at >= (date_trunc('day', now() AT TIME ZONE c.timezone) AT TIME ZONE c.timezone)
       )::bigint AS ai_spend_today_micros,
       -- Stored in US cents; shown in millionths of a dollar like every other cost.
       (c.daily_cost_ceiling_minor::bigint * 10000) AS daily_ceiling_micros
FROM clients c;
--> statement-breakpoint

-- 2. What is set up for each business, for the onboarding checklist. Every column is a count or a
--    yes/no: whether there is a menu, not what is on it; whether an alert number is set, not what
--    it is.
CREATE VIEW "client_setup" AS
SELECT c.id AS client_id,
       (SELECT count(*) FROM phone_numbers p WHERE p.client_id = c.id)::int AS phone_numbers,
       (SELECT count(*) FROM phone_numbers p
          WHERE p.client_id = c.id AND p.access_token_encrypted IS NOT NULL)::int AS numbers_with_token,
       EXISTS (SELECT 1 FROM staff_users s WHERE s.client_id = c.id AND s.role = 'owner') AS has_owner_login,
       (SELECT count(*) FROM knowledge_items k
          WHERE k.client_id = c.id AND k.kind = 'menu_item' AND k.available)::int AS menu_items,
       (SELECT count(*) FROM knowledge_items k
          WHERE k.client_id = c.id AND k.kind = 'service' AND k.available
            AND k.duration_minutes IS NOT NULL)::int AS bookable_services,
       EXISTS (SELECT 1 FROM knowledge_items k
                 WHERE k.client_id = c.id AND k.kind = 'hours'
                   AND (k.data -> 'week') IS NOT NULL) AS has_opening_hours,
       (SELECT count(*) FROM knowledge_items k
          WHERE k.client_id = c.id AND k.kind IN ('faq', 'policy'))::int AS faqs_and_policies,
       (COALESCE(c.settings #>> '{alerts,phone}', '') <> '') AS has_alert_phone,
       (c.daily_cost_ceiling_minor IS NOT NULL) AS has_cost_limit,
       EXISTS (SELECT 1 FROM messages m
                 WHERE m.client_id = c.id AND m.direction = 'inbound') AS has_customer_message,
       EXISTS (SELECT 1 FROM orders o WHERE o.client_id = c.id) AS has_order
FROM clients c;
--> statement-breakpoint
REVOKE ALL ON "client_setup" FROM PUBLIC, app_tenant;
--> statement-breakpoint
GRANT SELECT ON "client_setup" TO app_admin;
