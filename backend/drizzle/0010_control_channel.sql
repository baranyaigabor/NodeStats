CREATE TABLE "monitor_command" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"node_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"args" jsonb NOT NULL,
	"state" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"request_key" text,
	"requested_by" text NOT NULL,
	"channel" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	"acked_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"timeout_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"result" jsonb,
	"failure_code" text,
	CONSTRAINT "monitor_command_state_check" CHECK ("monitor_command"."state" IN ('queued','sent','acked','running','succeeded','failed','expired','cancelled'))
);
--> statement-breakpoint
ALTER TABLE "monitor_node" ADD COLUMN "capabilities" jsonb;--> statement-breakpoint
ALTER TABLE "monitor_node" ADD COLUMN "capabilities_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "monitor_node" ADD COLUMN "control_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "monitor_command" ADD CONSTRAINT "monitor_command_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_command" ADD CONSTRAINT "monitor_command_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_command_node_state_idx" ON "monitor_command" USING btree ("node_id","state");--> statement-breakpoint
CREATE INDEX "monitor_command_node_created_idx" ON "monitor_command" USING btree ("node_id","created_at");--> statement-breakpoint
CREATE INDEX "monitor_command_finished_idx" ON "monitor_command" USING btree ("finished_at");--> statement-breakpoint
CREATE INDEX "monitor_command_queued_expiry_idx" ON "monitor_command" USING btree ("expires_at") WHERE "monitor_command"."state" = 'queued';--> statement-breakpoint
CREATE INDEX "monitor_command_inflight_timeout_idx" ON "monitor_command" USING btree ("timeout_at") WHERE "monitor_command"."state" IN ('sent','acked','running');--> statement-breakpoint
CREATE UNIQUE INDEX "monitor_command_request_key_idx" ON "monitor_command" USING btree ("node_id","request_key") WHERE "monitor_command"."request_key" IS NOT NULL;