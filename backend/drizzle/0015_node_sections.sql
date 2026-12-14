CREATE TABLE "monitor_node_section" (
	"node_id" uuid NOT NULL,
	"name" text NOT NULL,
	"user_id" text NOT NULL,
	"payload" jsonb,
	"payload_kind" text NOT NULL,
	"size_bytes" integer DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"tier" text,
	"collected_at" timestamp with time zone,
	"interval_ms" integer,
	"partial" boolean DEFAULT false NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"section_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "monitor_node_section_node_id_name_pk" PRIMARY KEY("node_id","name"),
	CONSTRAINT "monitor_node_section_kind_check" CHECK ("monitor_node_section"."payload_kind" IN ('typed','unvalidated')),
	CONSTRAINT "monitor_node_section_status_check" CHECK ("monitor_node_section"."status" IN ('ok','stale','unknown','denied','unsupported'))
);
--> statement-breakpoint
ALTER TABLE "monitor_node_section" ADD CONSTRAINT "monitor_node_section_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_node_section" ADD CONSTRAINT "monitor_node_section_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_node_section_received_idx" ON "monitor_node_section" USING btree ("received_at");--> statement-breakpoint
ALTER TABLE "monitor_node" DROP COLUMN "process_sample";--> statement-breakpoint
ALTER TABLE "monitor_node" DROP COLUMN "process_sample_at";