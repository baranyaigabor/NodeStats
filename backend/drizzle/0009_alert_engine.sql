CREATE TABLE "monitor_alert_delivery" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"channel" text NOT NULL,
	"destination_fingerprint" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "monitor_alert_delivery_event_channel_unique" UNIQUE("event_id","channel")
);
--> statement-breakpoint
CREATE TABLE "monitor_alert_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"node_id" uuid,
	"node_name" text NOT NULL,
	"rule_key" text NOT NULL,
	"episode" integer NOT NULL,
	"transition" text NOT NULL,
	"reason" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"suppressed_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_alert_event_idempotency_unique" UNIQUE("user_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "monitor_alert_mute" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"scope" jsonb NOT NULL,
	"muted_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_alert_mute_scope_unique" UNIQUE("user_id","scope_key")
);
--> statement-breakpoint
CREATE TABLE "monitor_alert_settings" (
	"user_id" text PRIMARY KEY NOT NULL,
	"server_evaluation" boolean DEFAULT false NOT NULL,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"preferences" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"no_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"next_evaluation_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "monitor_alert_state" (
	"user_id" text NOT NULL,
	"rule_key" text NOT NULL,
	"node_key" text NOT NULL,
	"node_id" uuid,
	"state" text DEFAULT 'ok' NOT NULL,
	"episode" integer DEFAULT 0 NOT NULL,
	"pending_ms" integer DEFAULT 0 NOT NULL,
	"last_observed_at" timestamp with time zone,
	"last_kind" text,
	"last_known_at" timestamp with time zone,
	"since" timestamp with time zone,
	"last_value" double precision,
	"detail" text,
	"announced_episode" integer DEFAULT 0 NOT NULL,
	"last_notified_at" timestamp with time zone,
	"snoozed_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_alert_state_user_id_rule_key_node_key_pk" PRIMARY KEY("user_id","rule_key","node_key")
);
--> statement-breakpoint
ALTER TABLE "monitor_alert_delivery" ADD CONSTRAINT "monitor_alert_delivery_event_id_monitor_alert_event_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."monitor_alert_event"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_alert_delivery" ADD CONSTRAINT "monitor_alert_delivery_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_alert_event" ADD CONSTRAINT "monitor_alert_event_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_alert_event" ADD CONSTRAINT "monitor_alert_event_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_alert_mute" ADD CONSTRAINT "monitor_alert_mute_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_alert_settings" ADD CONSTRAINT "monitor_alert_settings_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_alert_state" ADD CONSTRAINT "monitor_alert_state_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_alert_state" ADD CONSTRAINT "monitor_alert_state_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_alert_delivery_queue_idx" ON "monitor_alert_delivery" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "monitor_alert_event_account_time_idx" ON "monitor_alert_event" USING btree ("user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "monitor_alert_event_time_idx" ON "monitor_alert_event" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "monitor_alert_mute_expiry_idx" ON "monitor_alert_mute" USING btree ("muted_until");--> statement-breakpoint
CREATE INDEX "monitor_alert_settings_schedule_idx" ON "monitor_alert_settings" USING btree ("server_evaluation","next_evaluation_at");--> statement-breakpoint
CREATE INDEX "monitor_alert_state_snooze_idx" ON "monitor_alert_state" USING btree ("snoozed_until");--> statement-breakpoint
CREATE INDEX "monitor_alert_state_node_idx" ON "monitor_alert_state" USING btree ("node_id");