CREATE TABLE "monitor_cleanup_protection" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"node_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"value" text NOT NULL,
	"label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_cleanup_protection_node_kind_value_unique" UNIQUE("node_id","kind","value"),
	CONSTRAINT "monitor_cleanup_protection_kind_valid" CHECK ("monitor_cleanup_protection"."kind" IN ('item','imageRepository','composeProjectVolume')),
	CONSTRAINT "monitor_cleanup_protection_value_valid" CHECK (length("monitor_cleanup_protection"."value") BETWEEN 1 AND 300)
);
--> statement-breakpoint
ALTER TABLE "monitor_cleanup_protection" ADD CONSTRAINT "monitor_cleanup_protection_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_cleanup_protection" ADD CONSTRAINT "monitor_cleanup_protection_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_cleanup_protection_node_idx" ON "monitor_cleanup_protection" USING btree ("node_id","created_at");