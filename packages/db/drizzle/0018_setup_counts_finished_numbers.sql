-- The onboarding checklist should count a WhatsApp number only once its connection has finished.
-- A number whose Embedded Signup started but stopped at a failing step is "unfinished", and the
-- checklist says so instead of ticking "connected". New columns go at the end, as CREATE OR
-- REPLACE VIEW requires; the grants stay as they were.
CREATE OR REPLACE VIEW "client_setup" AS
SELECT c.id AS client_id,
       (SELECT count(*) FROM phone_numbers p
          WHERE p.client_id = c.id AND p.connection_status = 'connected')::int AS phone_numbers,
       (SELECT count(*) FROM phone_numbers p
          WHERE p.client_id = c.id AND p.connection_status = 'connected'
            AND p.access_token_encrypted IS NOT NULL)::int AS numbers_with_token,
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
       EXISTS (SELECT 1 FROM orders o WHERE o.client_id = c.id) AS has_order,
       (SELECT count(*) FROM phone_numbers p
          WHERE p.client_id = c.id AND p.connection_status <> 'connected')::int AS numbers_unfinished
FROM clients c;
