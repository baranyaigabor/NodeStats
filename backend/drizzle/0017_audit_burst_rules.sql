CREATE TABLE "monitor_audit_rule" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"kinds" text[] NOT NULL,
	"threshold" integer NOT NULL,
	"window_minutes" integer NOT NULL,
	"node_id" uuid,
	"no_data" text DEFAULT 'keep' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_audit_rule_threshold" CHECK ("monitor_audit_rule"."threshold" > 0),
	CONSTRAINT "monitor_audit_rule_window" CHECK ("monitor_audit_rule"."window_minutes" > 0),
	CONSTRAINT "monitor_audit_rule_kinds" CHECK (cardinality("monitor_audit_rule"."kinds") > 0)
);
--> statement-breakpoint
ALTER TABLE "monitor_audit_rule" ADD CONSTRAINT "monitor_audit_rule_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_audit_rule" ADD CONSTRAINT "monitor_audit_rule_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_audit_rule_owner_idx" ON "monitor_audit_rule" USING btree ("user_id");