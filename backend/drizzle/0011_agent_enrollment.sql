CREATE TABLE "monitor_enrollment" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"label" text,
	"platform" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"redeemed_at" timestamp with time zone,
	"node_id" uuid,
	CONSTRAINT "monitor_enrollment_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "monitor_enrollment_platform_check" CHECK ("monitor_enrollment"."platform" IS NULL OR "monitor_enrollment"."platform" IN ('macos','linux','windows','container')),
	CONSTRAINT "monitor_enrollment_closed_once_check" CHECK (NOT ("monitor_enrollment"."revoked_at" IS NOT NULL AND "monitor_enrollment"."redeemed_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "monitor_enrollment" ADD CONSTRAINT "monitor_enrollment_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_enrollment" ADD CONSTRAINT "monitor_enrollment_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_enrollment_owner_idx" ON "monitor_enrollment" USING btree ("user_id","expires_at");