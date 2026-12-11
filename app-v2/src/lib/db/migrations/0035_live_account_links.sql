-- Live accounts (2026-12-11, product owner): manual AIO tenant → HubSpot company
-- links set by an admin on /admin/live-accounts. EasyOB-only; nothing in HubSpot
-- changes. Additive: a new table, no existing row touched.
CREATE TABLE IF NOT EXISTS "live_account_links" (
  "tenant_id" text PRIMARY KEY NOT NULL,
  "hubspot_company_id" text NOT NULL,
  "hubspot_company_name" text NOT NULL,
  "linked_by" text,
  "linked_at" timestamp with time zone DEFAULT now() NOT NULL
);
