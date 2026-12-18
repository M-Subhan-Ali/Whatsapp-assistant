-- One calendar per business: no two live bookings may overlap in time. A booking occupies its
-- start until blocked_until (its end plus the gap kept after it). Cancelled and done bookings
-- do not hold a time. Ranges are half-open, so one may start exactly as another's gap ends.
-- btree_gist lets a uuid equality sit in the same index as the time-range overlap test.
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_no_overlap"
  EXCLUDE USING gist ("client_id" WITH =, tstzrange("starts_at", "blocked_until") WITH &&)
  WHERE ("status" IN ('pending', 'confirmed'));
