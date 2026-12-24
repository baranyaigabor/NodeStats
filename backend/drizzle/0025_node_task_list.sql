CREATE TABLE "monitor_node_task_list" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"collected_at" timestamp with time zone NOT NULL,
	"payload" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "monitor_node_task_list" ADD CONSTRAINT "monitor_node_task_list_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_node_task_list_collected_idx" ON "monitor_node_task_list" USING btree ("collected_at");