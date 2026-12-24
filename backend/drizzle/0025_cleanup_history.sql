CREATE TABLE "monitor_cleanup_choice" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"node_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"value" text NOT NULL,
	"label" text,
	"untick_count" integer DEFAULT 1 NOT NULL,
	"dismissed" boolean DEFAULT false NOT NULL,
	"last_unticked_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_cleanup_choice_user_node_kind_value_unique" UNIQUE("user_id","node_id","kind","value"),
	CONSTRAINT "monitor_cleanup_choice_kind_valid" CHECK ("monitor_cleanup_choice"."kind" IN ('item','imageRepository','composeProjectVolume')),
	CONSTRAINT "monitor_cleanup_choice_value_valid" CHECK (length("monitor_cleanup_choice"."value") BETWEEN 1 AND 300),
	CONSTRAINT "monitor_cleanup_choice_untick_count_valid" CHECK ("monitor_cleanup_choice"."untick_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "monitor_cleanup_observation" (
	"node_id" uuid NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"display_name" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "monitor_cleanup_observation_node_id_key_pk" PRIMARY KEY("node_id","key"),
	CONSTRAINT "monitor_cleanup_observation_kind_valid" CHECK ("monitor_cleanup_observation"."kind" IN ('image','volume','container')),
	CONSTRAINT "monitor_cleanup_observation_key_valid" CHECK (length("monitor_cleanup_observation"."key") BETWEEN 1 AND 840)
);
--> statement-breakpoint
CREATE TABLE "monitor_cleanup_regret" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"pattern" text NOT NULL,
	"display_name" text,
	"count" integer DEFAULT 1 NOT NULL,
	"removed_job_id" uuid,
	"compose_project" text,
	"last_removed_at" timestamp with time zone NOT NULL,
	"last_reappeared_at" timestamp with time zone NOT NULL,
	CONSTRAINT "monitor_cleanup_regret_node_kind_pattern_unique" UNIQUE("node_id","kind","pattern"),
	CONSTRAINT "monitor_cleanup_regret_kind_valid" CHECK ("monitor_cleanup_regret"."kind" IN ('image','volume')),
	CONSTRAINT "monitor_cleanup_regret_pattern_valid" CHECK (length("monitor_cleanup_regret"."pattern") BETWEEN 1 AND 300),
	CONSTRAINT "monitor_cleanup_regret_count_valid" CHECK ("monitor_cleanup_regret"."count" >= 1)
);
--> statement-breakpoint
ALTER TABLE "monitor_cleanup_item" ADD COLUMN "compose_project" text;--> statement-breakpoint
ALTER TABLE "monitor_cleanup_choice" ADD CONSTRAINT "monitor_cleanup_choice_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_cleanup_choice" ADD CONSTRAINT "monitor_cleanup_choice_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_cleanup_observation" ADD CONSTRAINT "monitor_cleanup_observation_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_cleanup_regret" ADD CONSTRAINT "monitor_cleanup_regret_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_cleanup_choice_user_node_idx" ON "monitor_cleanup_choice" USING btree ("user_id","node_id","untick_count");--> statement-breakpoint
CREATE INDEX "monitor_cleanup_observation_node_last_seen_idx" ON "monitor_cleanup_observation" USING btree ("node_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "monitor_cleanup_regret_node_reappeared_idx" ON "monitor_cleanup_regret" USING btree ("node_id","last_reappeared_at");