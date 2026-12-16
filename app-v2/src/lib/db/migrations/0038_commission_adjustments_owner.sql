-- Hardware commissions report: the exclude_rep adjustment kind (a deal owner who never earns commission).
-- Additive: two nullable columns.
ALTER TABLE "commission_adjustments" ADD COLUMN IF NOT EXISTS "owner_id" text;
--> statement-breakpoint
ALTER TABLE "commission_adjustments" ADD COLUMN IF NOT EXISTS "owner_name" text;
