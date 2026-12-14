ALTER TABLE "monitor_node" ADD COLUMN "process_sample" jsonb;--> statement-breakpoint
ALTER TABLE "monitor_node" ADD COLUMN "process_sample_at" timestamp with time zone;