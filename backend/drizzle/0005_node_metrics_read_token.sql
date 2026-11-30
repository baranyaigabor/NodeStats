ALTER TABLE "monitor_node" ADD COLUMN "metrics_read_hash" text;--> statement-breakpoint
ALTER TABLE "monitor_node" ADD CONSTRAINT "monitor_node_metrics_read_hash_unique" UNIQUE("metrics_read_hash");