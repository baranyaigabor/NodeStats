CREATE TABLE "monitor_rollup_hour" (
	"node_id" uuid NOT NULL,
	"key" text NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"total" double precision NOT NULL,
	"samples" integer NOT NULL,
	"low" double precision NOT NULL,
	"high" double precision NOT NULL,
	"sketch" "bytea",
	CONSTRAINT "monitor_rollup_hour_node_id_key_bucket_start_pk" PRIMARY KEY("node_id","key","bucket_start"),
	CONSTRAINT "monitor_rollup_hour_valid" CHECK ("monitor_rollup_hour"."samples" > 0 AND "monitor_rollup_hour"."low" <= "monitor_rollup_hour"."high" AND date_trunc('hour', "monitor_rollup_hour"."bucket_start" AT TIME ZONE 'UTC') = "monitor_rollup_hour"."bucket_start" AT TIME ZONE 'UTC')
);
--> statement-breakpoint
CREATE TABLE "monitor_rollup_minute" (
	"node_id" uuid NOT NULL,
	"key" text NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"total" double precision NOT NULL,
	"samples" integer NOT NULL,
	"low" double precision NOT NULL,
	"high" double precision NOT NULL,
	"sketch" "bytea",
	CONSTRAINT "monitor_rollup_minute_node_id_key_bucket_start_pk" PRIMARY KEY("node_id","key","bucket_start"),
	CONSTRAINT "monitor_rollup_minute_valid" CHECK ("monitor_rollup_minute"."samples" > 0 AND "monitor_rollup_minute"."low" <= "monitor_rollup_minute"."high" AND date_trunc('minute', "monitor_rollup_minute"."bucket_start" AT TIME ZONE 'UTC') = "monitor_rollup_minute"."bucket_start" AT TIME ZONE 'UTC')
);
--> statement-breakpoint
ALTER TABLE "monitor_rollup_hour" ADD CONSTRAINT "monitor_rollup_hour_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_rollup_minute" ADD CONSTRAINT "monitor_rollup_minute_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_rollup_hour_time_idx" ON "monitor_rollup_hour" USING btree ("bucket_start","node_id");--> statement-breakpoint
CREATE INDEX "monitor_rollup_minute_time_idx" ON "monitor_rollup_minute" USING btree ("bucket_start","node_id");