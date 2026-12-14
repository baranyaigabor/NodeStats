CREATE TABLE "monitor_audit_bucket" (
	"node_id" uuid NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"service" text DEFAULT '' NOT NULL,
	"bucket_seconds" integer NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "monitor_audit_bucket_node_id_bucket_start_kind_service_pk" PRIMARY KEY("node_id","bucket_start","kind","service"),
	CONSTRAINT "monitor_audit_bucket_count" CHECK ("monitor_audit_bucket"."count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "monitor_audit_state" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"coverage" text,
	"events_status" text NOT NULL,
	"journal_status" text,
	"authlog_status" text,
	"last_ok_at" timestamp with time zone,
	"bucket_seconds" integer,
	"events_dropped" integer DEFAULT 0 NOT NULL,
	"sessions_status" text,
	"sessions_source" text,
	"sessions_total" integer,
	"sessions_remote" integer,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "monitor_drift_event" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "monitor_drift_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"node_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"category" text NOT NULL,
	"subject" text,
	"attribute" text NOT NULL,
	"change" text NOT NULL,
	"old_value" text,
	"new_value" text,
	"detected_at" timestamp with time zone NOT NULL,
	CONSTRAINT "monitor_drift_event_change" CHECK ("monitor_drift_event"."change" IN ('changed', 'added', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "monitor_drift_state" (
	"node_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"facts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"baseline_complete" boolean DEFAULT false NOT NULL,
	"complete_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_drift_state_node_id_scope_pk" PRIMARY KEY("node_id","scope"),
	CONSTRAINT "monitor_drift_state_scope" CHECK ("monitor_drift_state"."scope" IN ('host', 'workloads'))
);
--> statement-breakpoint
CREATE TABLE "monitor_service_map" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"partial" boolean DEFAULT false NOT NULL,
	"graph" jsonb,
	"graph_hash" text,
	"snapshot_id" bigint,
	"engines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"collected_at" timestamp with time zone,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "monitor_service_map_snapshot" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "monitor_service_map_snapshot_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"node_id" uuid NOT NULL,
	"collected_at" timestamp with time zone,
	"received_at" timestamp with time zone NOT NULL,
	"graph_hash" text NOT NULL,
	"node_count" integer NOT NULL,
	"edge_count" integer NOT NULL,
	"partial" boolean DEFAULT false NOT NULL,
	"graph" jsonb NOT NULL,
	"engines" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "monitor_uptime_check" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text,
	"target" text,
	"state" text NOT NULL,
	"state_since" timestamp with time zone,
	"checked_at" timestamp with time zone NOT NULL,
	"source_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"latency_ms" integer,
	"http_status" integer,
	"tls_error" text,
	"cert_not_after" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"stale_after_seconds" integer NOT NULL,
	CONSTRAINT "monitor_uptime_check_name_unique" UNIQUE("node_id","name"),
	CONSTRAINT "monitor_uptime_check_state" CHECK ("monitor_uptime_check"."state" IN ('up', 'down'))
);
--> statement-breakpoint
CREATE TABLE "monitor_uptime_event" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "monitor_uptime_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"check_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"detail" text
);
--> statement-breakpoint
CREATE TABLE "monitor_uptime_result" (
	"check_id" uuid NOT NULL,
	"source_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"state" text NOT NULL,
	"latency_ms" integer,
	"http_status" integer,
	"tls_error" text,
	CONSTRAINT "monitor_uptime_result_check_id_source_at_pk" PRIMARY KEY("check_id","source_at")
);
--> statement-breakpoint
CREATE TABLE "monitor_uptime_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"threshold" integer NOT NULL,
	"node_id" uuid,
	"check_name" text,
	"no_data" text DEFAULT 'keep' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_uptime_rule_kind" CHECK ("monitor_uptime_rule"."kind" IN ('tls-expiry', 'check-down')),
	CONSTRAINT "monitor_uptime_rule_threshold" CHECK ("monitor_uptime_rule"."threshold" > 0)
);
--> statement-breakpoint
ALTER TABLE "monitor_audit_bucket" ADD CONSTRAINT "monitor_audit_bucket_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_audit_state" ADD CONSTRAINT "monitor_audit_state_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_drift_event" ADD CONSTRAINT "monitor_drift_event_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_drift_state" ADD CONSTRAINT "monitor_drift_state_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_service_map" ADD CONSTRAINT "monitor_service_map_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_service_map_snapshot" ADD CONSTRAINT "monitor_service_map_snapshot_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_uptime_check" ADD CONSTRAINT "monitor_uptime_check_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_uptime_event" ADD CONSTRAINT "monitor_uptime_event_check_id_monitor_uptime_check_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."monitor_uptime_check"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_uptime_event" ADD CONSTRAINT "monitor_uptime_event_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_uptime_result" ADD CONSTRAINT "monitor_uptime_result_check_id_monitor_uptime_check_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."monitor_uptime_check"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_uptime_rule" ADD CONSTRAINT "monitor_uptime_rule_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_uptime_rule" ADD CONSTRAINT "monitor_uptime_rule_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_drift_event_node_idx" ON "monitor_drift_event" USING btree ("node_id","detected_at");--> statement-breakpoint
CREATE INDEX "monitor_service_map_snapshot_node_idx" ON "monitor_service_map_snapshot" USING btree ("node_id","id");--> statement-breakpoint
CREATE INDEX "monitor_uptime_event_node_idx" ON "monitor_uptime_event" USING btree ("node_id","at");--> statement-breakpoint
CREATE INDEX "monitor_uptime_event_check_idx" ON "monitor_uptime_event" USING btree ("check_id","at");--> statement-breakpoint
CREATE INDEX "monitor_uptime_result_time_idx" ON "monitor_uptime_result" USING btree ("check_id","checked_at");--> statement-breakpoint
CREATE INDEX "monitor_uptime_rule_owner_idx" ON "monitor_uptime_rule" USING btree ("user_id");