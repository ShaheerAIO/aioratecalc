-- Quote-approval tickets made admin-configurable (2026-12-22, product owner):
-- they were opened unowned in the Sales ticket pipeline, so nobody saw them.
-- Seeded with the product owner's pick: the Billing pipeline, owned by
-- Elizabeth Phillips (HubSpot owner 161690499), Joe Mendonca (166240618)
-- emailed as well. Additive only.
CREATE TABLE IF NOT EXISTS "approval_ticket_policy" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "pipeline_id" text,
  "owner_id" text,
  "notify_owner_ids" jsonb,
  "updated_by_user_id" uuid REFERENCES "users"("id"),
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
INSERT INTO "approval_ticket_policy" ("pipeline_id", "owner_id", "notify_owner_ids")
SELECT '2261013189', '161690499', '["166240618"]'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM "approval_ticket_policy");
