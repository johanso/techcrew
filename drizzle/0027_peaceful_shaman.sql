ALTER TABLE "pull_requests" ADD COLUMN "reviewed_head_sha" text;--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "gate" jsonb;