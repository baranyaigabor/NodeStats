ALTER TABLE "monitor_audit_rule" ADD COLUMN "services" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "monitor_audit_state" ADD COLUMN "eventlog_status" text;--> statement-breakpoint
ALTER TABLE "monitor_audit_state" ADD COLUMN "unifiedlog_status" text;