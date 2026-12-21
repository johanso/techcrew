ALTER TABLE "workspaces" ADD COLUMN "run_cost_cap_cents" integer DEFAULT 300 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "monthly_cost_cap_cents" integer;