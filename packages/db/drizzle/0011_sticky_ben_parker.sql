ALTER TABLE "bookings" DROP CONSTRAINT "bookings_service_id_knowledge_items_id_fk";
--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_service_id_knowledge_items_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."knowledge_items"("id") ON DELETE set null ON UPDATE no action;