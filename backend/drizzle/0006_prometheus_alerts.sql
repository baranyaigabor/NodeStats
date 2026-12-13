CREATE TABLE "monitor_prometheus_alert" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"rule" jsonb NOT NULL,
	"status" jsonb NOT NULL,
	"next_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempt_id" uuid
);
--> statement-breakpoint
ALTER TABLE "monitor_prometheus_alert" ADD CONSTRAINT "monitor_prometheus_alert_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_prometheus_alert_schedule_idx" ON "monitor_prometheus_alert" USING btree ("user_id","next_at");