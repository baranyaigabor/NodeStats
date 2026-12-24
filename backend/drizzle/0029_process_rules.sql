CREATE TABLE "monitor_process_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"node_id" uuid NOT NULL,
	"process_name" text NOT NULL,
	"kind" text NOT NULL,
	"threshold" double precision,
	"duration_minutes" integer NOT NULL,
	"no_data" text DEFAULT 'keep' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"confirmed" boolean DEFAULT false NOT NULL,
	"seen_at" timestamp with time zone,
	"restart_timestamps" jsonb DEFAULT '{"lastCollectedAt":null,"events":[]}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_process_rule_kind" CHECK ("monitor_process_rule"."kind" IN ('notRunning', 'cpuAbove', 'memoryAbove', 'restarting')),
	CONSTRAINT "monitor_process_rule_process_name" CHECK (length("monitor_process_rule"."process_name") BETWEEN 1 AND 120),
	CONSTRAINT "monitor_process_rule_duration" CHECK ("monitor_process_rule"."duration_minutes" > 0),
	CONSTRAINT "monitor_process_rule_no_data" CHECK ("monitor_process_rule"."no_data" IN ('keep', 'resolve', 'fire'))
);
--> statement-breakpoint
ALTER TABLE "monitor_process_rule" ADD CONSTRAINT "monitor_process_rule_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_process_rule" ADD CONSTRAINT "monitor_process_rule_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_process_rule_owner_idx" ON "monitor_process_rule" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "monitor_process_rule_node_idx" ON "monitor_process_rule" USING btree ("node_id");