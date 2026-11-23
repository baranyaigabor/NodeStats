CREATE TABLE "monitor_folder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "monitor_minute" (
	"node_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"statistics" jsonb NOT NULL,
	CONSTRAINT "monitor_minute_node_id_at_pk" PRIMARY KEY("node_id","at")
);
--> statement-breakpoint
CREATE TABLE "monitor_node" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"platform" text NOT NULL,
	"workload" text,
	"hostname" text,
	"arch" text,
	"os_version" text,
	"folder_id" uuid,
	"position" integer DEFAULT 0 NOT NULL,
	"token_hash" text NOT NULL,
	"last_seen" timestamp with time zone,
	"sample_at" timestamp with time zone,
	"metrics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "monitor_node_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "monitor_pair" (
	"code" text PRIMARY KEY NOT NULL,
	"secret_hash" text NOT NULL,
	"token_hash" text NOT NULL,
	"identity" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"node_id" uuid,
	CONSTRAINT "monitor_pair_secret_hash_unique" UNIQUE("secret_hash")
);
--> statement-breakpoint
CREATE TABLE "monitor_sample" (
	"node_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"readings" jsonb NOT NULL,
	CONSTRAINT "monitor_sample_node_id_at_pk" PRIMARY KEY("node_id","at")
);
--> statement-breakpoint
ALTER TABLE "monitor_folder" ADD CONSTRAINT "monitor_folder_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_minute" ADD CONSTRAINT "monitor_minute_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_node" ADD CONSTRAINT "monitor_node_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_node" ADD CONSTRAINT "monitor_node_folder_id_monitor_folder_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."monitor_folder"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_pair" ADD CONSTRAINT "monitor_pair_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_sample" ADD CONSTRAINT "monitor_sample_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_folder_owner_idx" ON "monitor_folder" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "monitor_minute_time_idx" ON "monitor_minute" USING btree ("at");--> statement-breakpoint
CREATE INDEX "monitor_node_owner_idx" ON "monitor_node" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "monitor_pair_expiry_idx" ON "monitor_pair" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "monitor_sample_time_idx" ON "monitor_sample" USING btree ("at");