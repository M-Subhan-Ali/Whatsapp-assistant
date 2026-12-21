ALTER TABLE "phone_numbers" ADD COLUMN "registration_pin_encrypted" text;--> statement-breakpoint
ALTER TABLE "phone_numbers" ADD COLUMN "connection_status" text DEFAULT 'connected' NOT NULL;--> statement-breakpoint
ALTER TABLE "phone_numbers" ADD COLUMN "connection_detail" text;