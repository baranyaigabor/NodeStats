CREATE TABLE "monitor_backfill_receipt" (
	"node_id" uuid NOT NULL,
	"segment_id" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_backfill_receipt_node_id_segment_id_pk" PRIMARY KEY("node_id","segment_id")
);
--> statement-breakpoint
ALTER TABLE "monitor_backfill_receipt" ADD CONSTRAINT "monitor_backfill_receipt_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_backfill_receipt_received_idx" ON "monitor_backfill_receipt" USING btree ("received_at");