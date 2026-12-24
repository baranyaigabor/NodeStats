ALTER TABLE "monitor_backfill_receipt" ADD COLUMN "earliest_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "monitor_backfill_receipt" ADD COLUMN "latest_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "monitor_backfill_receipt" ADD COLUMN "stored_count" integer;