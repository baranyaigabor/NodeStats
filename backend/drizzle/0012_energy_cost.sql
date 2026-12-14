CREATE TABLE "monitor_energy_cursor" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"source_key" text NOT NULL,
	"kind" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"value" double precision,
	"expected_until" timestamp with time zone NOT NULL,
	"tracked_from" timestamp with time zone NOT NULL,
	CONSTRAINT "monitor_energy_cursor_kind" CHECK ("monitor_energy_cursor"."kind" IN ('power', 'counter'))
);
--> statement-breakpoint
CREATE TABLE "monitor_energy_hour" (
	"node_id" uuid NOT NULL,
	"bucket_start" timestamp with time zone NOT NULL,
	"energy_wh" double precision NOT NULL,
	"covered_seconds" double precision NOT NULL,
	"expected_seconds" double precision NOT NULL,
	CONSTRAINT "monitor_energy_hour_node_id_bucket_start_pk" PRIMARY KEY("node_id","bucket_start"),
	CONSTRAINT "monitor_energy_hour_valid" CHECK ("monitor_energy_hour"."energy_wh" >= 0 AND "monitor_energy_hour"."covered_seconds" >= 0 AND "monitor_energy_hour"."expected_seconds" >= 0 AND date_trunc('hour', "monitor_energy_hour"."bucket_start" AT TIME ZONE 'UTC') = "monitor_energy_hour"."bucket_start" AT TIME ZONE 'UTC')
);
--> statement-breakpoint
CREATE TABLE "monitor_energy_source" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"power_key" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "monitor_energy_tariff" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"currency" char(3) NOT NULL,
	"price_per_kwh" numeric(14, 6) NOT NULL,
	"billing_time_zone" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "monitor_energy_tariff_effective_unique" UNIQUE("user_id","effective_from"),
	CONSTRAINT "monitor_energy_tariff_price" CHECK ("monitor_energy_tariff"."price_per_kwh" > 0)
);
--> statement-breakpoint
ALTER TABLE "monitor_energy_cursor" ADD CONSTRAINT "monitor_energy_cursor_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_energy_hour" ADD CONSTRAINT "monitor_energy_hour_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_energy_source" ADD CONSTRAINT "monitor_energy_source_node_id_monitor_node_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."monitor_node"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_energy_tariff" ADD CONSTRAINT "monitor_energy_tariff_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "monitor_energy_hour_time_idx" ON "monitor_energy_hour" USING btree ("bucket_start");