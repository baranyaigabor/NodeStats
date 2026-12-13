CREATE TABLE "monitor_notification_channel" (
	"user_id" text NOT NULL,
	"channel" text NOT NULL,
	"enabled" boolean NOT NULL,
	"destination" text NOT NULL,
	"excluded_node_ids" uuid[] NOT NULL,
	CONSTRAINT "monitor_notification_channel_user_id_channel_pk" PRIMARY KEY("user_id","channel")
);
--> statement-breakpoint
ALTER TABLE "monitor_notification_channel" ADD CONSTRAINT "monitor_notification_channel_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;