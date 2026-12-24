CREATE TABLE "monitor_process_minute" (
	"node_id" uuid NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"sample_count" integer NOT NULL,
	"rows" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "monitor_process_minute_node_id_bucket_start_pk" PRIMARY KEY("node_id","bucket_start")
);
--> statement-breakpoint
ALTER TABLE "monitor_process_minute" ADD CONSTRAINT "monitor_process_minute_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_process_minute_bucket_idx" ON "monitor_process_minute" USING btree ("bucket_start");