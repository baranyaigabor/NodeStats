CREATE TABLE "monitor_anomaly_rule" (
	"user_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean NOT NULL,
	"window_hours" integer NOT NULL,
	"min_r_squared" double precision NOT NULL,
	"min_growth_bytes_per_hour" double precision NOT NULL,
	"min_samples" integer NOT NULL,
	"min_coverage" double precision NOT NULL,
	"confirm_minutes" integer NOT NULL,
	"no_data" text NOT NULL,
	"next_evaluation_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "monitor_anomaly_watch" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"node_id" uuid NOT NULL,
	"process_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_anomaly_watch_node_process_unique" UNIQUE("node_id","process_name")
);
--> statement-breakpoint
CREATE TABLE "monitor_memory_point" (
	"node_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"bucket_at" timestamp with time zone NOT NULL,
	"epoch" text DEFAULT '' NOT NULL,
	"bytes" double precision NOT NULL,
	"limit_bytes" double precision,
	"replicas" integer,
	CONSTRAINT "monitor_memory_point_node_id_subject_bucket_at_pk" PRIMARY KEY("node_id","subject","bucket_at"),
	CONSTRAINT "monitor_memory_point_valid" CHECK ("monitor_memory_point"."bytes" >= 0 AND ("monitor_memory_point"."limit_bytes" IS NULL OR "monitor_memory_point"."limit_bytes" > 0) AND ("monitor_memory_point"."replicas" IS NULL OR "monitor_memory_point"."replicas" >= 0))
);
--> statement-breakpoint
CREATE TABLE "monitor_memory_subject" (
	"node_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_memory_subject_node_id_subject_pk" PRIMARY KEY("node_id","subject")
);
--> statement-breakpoint
ALTER TABLE "monitor_alert_event" ADD COLUMN "data" jsonb;--> statement-breakpoint
ALTER TABLE "monitor_anomaly_rule" ADD CONSTRAINT "monitor_anomaly_rule_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_anomaly_watch" ADD CONSTRAINT "monitor_anomaly_watch_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_anomaly_watch" ADD CONSTRAINT "monitor_anomaly_watch_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_memory_point" ADD CONSTRAINT "monitor_memory_point_subject_fk" FOREIGN KEY ("node_id","subject") REFERENCES "public"."monitor_memory_subject"("node_id","subject") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_memory_subject" ADD CONSTRAINT "monitor_memory_subject_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_anomaly_rule_schedule_idx" ON "monitor_anomaly_rule" USING btree ("enabled","next_evaluation_at");--> statement-breakpoint
CREATE INDEX "monitor_anomaly_watch_user_idx" ON "monitor_anomaly_watch" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "monitor_memory_point_time_idx" ON "monitor_memory_point" USING btree ("bucket_at");--> statement-breakpoint
CREATE INDEX "monitor_memory_subject_updated_idx" ON "monitor_memory_subject" USING btree ("updated_at");