CREATE TABLE "monitor_benchmark_run" (
	"id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"node_id" uuid NOT NULL,
	"status" text NOT NULL,
	"test_version" text,
	"requested_settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"max_duration_ms" integer NOT NULL,
	"report" jsonb,
	"failure_code" text,
	"failure_message" text,
	"cancel_requested_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "monitor_benchmark_run_node_id_id_pk" PRIMARY KEY("node_id","id"),
	CONSTRAINT "monitor_benchmark_run_status_valid" CHECK ("monitor_benchmark_run"."status" IN ('queued','running','succeeded','failed','cancelled','expired')),
	CONSTRAINT "monitor_benchmark_run_budget_valid" CHECK ("monitor_benchmark_run"."max_duration_ms" > 0)
);
--> statement-breakpoint
CREATE TABLE "monitor_cleanup_inventory" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"revision" text NOT NULL,
	"collected_at" timestamp with time zone,
	"received_at" timestamp with time zone NOT NULL,
	"complete" boolean NOT NULL,
	"engines" jsonb NOT NULL,
	"system_log" text NOT NULL,
	"summary" jsonb NOT NULL,
	"resources" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "monitor_cleanup_item" (
	"node_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"item_id" text NOT NULL,
	"position" integer NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"instance" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retryable" boolean DEFAULT false NOT NULL,
	"estimated_bytes" double precision,
	"reclaimed_bytes" double precision,
	"message" text,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "monitor_cleanup_item_node_id_job_id_item_id_pk" PRIMARY KEY("node_id","job_id","item_id"),
	CONSTRAINT "monitor_cleanup_item_status_valid" CHECK ("monitor_cleanup_item"."status" IN ('pending','removed','wouldRemove','skippedInUse','skippedMissing','unsupported','failed','cancelled')),
	CONSTRAINT "monitor_cleanup_item_attempts_valid" CHECK ("monitor_cleanup_item"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "monitor_cleanup_job" (
	"id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"node_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"retry_of" uuid,
	"dry_run_id" uuid,
	"inventory_revision" text NOT NULL,
	"failure_code" text,
	"failure_message" text,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "monitor_cleanup_job_node_id_id_pk" PRIMARY KEY("node_id","id"),
	CONSTRAINT "monitor_cleanup_job_mode_valid" CHECK ("monitor_cleanup_job"."mode" IN ('dryRun','execute')),
	CONSTRAINT "monitor_cleanup_job_status_valid" CHECK ("monitor_cleanup_job"."status" IN ('queued','running','succeeded','partial','failed','expired','cancelled'))
);
--> statement-breakpoint
ALTER TABLE "monitor_benchmark_run" ADD CONSTRAINT "monitor_benchmark_run_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_benchmark_run" ADD CONSTRAINT "monitor_benchmark_run_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_cleanup_inventory" ADD CONSTRAINT "monitor_cleanup_inventory_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_cleanup_item" ADD CONSTRAINT "monitor_cleanup_item_job_fk" FOREIGN KEY ("node_id","job_id") REFERENCES "public"."monitor_cleanup_job"("node_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_cleanup_job" ADD CONSTRAINT "monitor_cleanup_job_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_cleanup_job" ADD CONSTRAINT "monitor_cleanup_job_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_benchmark_run_node_created_idx" ON "monitor_benchmark_run" USING btree ("node_id","created_at");--> statement-breakpoint
CREATE INDEX "monitor_benchmark_run_user_active_idx" ON "monitor_benchmark_run" USING btree ("user_id") WHERE "monitor_benchmark_run"."status" IN ('queued','running');--> statement-breakpoint
CREATE INDEX "monitor_benchmark_run_active_idx" ON "monitor_benchmark_run" USING btree ("status","lease_until") WHERE "monitor_benchmark_run"."status" IN ('queued','running');--> statement-breakpoint
CREATE INDEX "monitor_cleanup_job_node_created_idx" ON "monitor_cleanup_job" USING btree ("node_id","created_at");--> statement-breakpoint
CREATE INDEX "monitor_cleanup_job_active_idx" ON "monitor_cleanup_job" USING btree ("status") WHERE "monitor_cleanup_job"."status" IN ('queued','running');--> statement-breakpoint
CREATE UNIQUE INDEX "monitor_cleanup_job_approval_idx" ON "monitor_cleanup_job" USING btree ("node_id","dry_run_id") WHERE "monitor_cleanup_job"."dry_run_id" IS NOT NULL;