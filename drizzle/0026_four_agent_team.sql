ALTER TABLE "agent_runs" ADD COLUMN "difficulty" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "builder_model" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "builder_tier" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "reviewer_report" jsonb;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "security_pass" jsonb;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "rework_causes" jsonb;