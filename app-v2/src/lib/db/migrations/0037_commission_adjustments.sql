-- Hardware commissions report (2026-12-16): admin adjustments to computed
-- commissions. EasyOB-only; nothing in HubSpot changes. Additive: a new table,
-- no existing row touched. Soft delete only (deleted_at), for the audit trail.
CREATE TABLE IF NOT EXISTS "commission_adjustments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "kind" text NOT NULL,
  "company_id" text,
  "line_item_id" text,
  "plan" text,
  "scope" text,
  "reason" text,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone
);
--> statement-breakpoint
-- Seed: the November 2026 run's decisions (hardware-commissions-by-company-2026-11-v2.xlsx,
-- "Notes" and "By Company" sheets). Inserted once: skipped if any seed row exists.
INSERT INTO "commission_adjustments" ("kind", "company_id", "plan", "scope", "reason", "created_by")
SELECT v.kind, v.company_id, v.plan, v.scope, v.reason, 'seed'
FROM (VALUES
  -- Signed in September, hardware free
  ('waive_company', '322876121807', NULL, 'hardware', 'Signed Sept, hardware free (Smoked Out BBQ)'),
  ('waive_company', '322876239595', NULL, 'hardware', 'Signed Sept, hardware free (Summer Kitchen + Bakeshop)'),
  ('waive_company', '331743626983', NULL, 'hardware', 'Signed Sept, hardware free (Citybachi - Antioch)'),
  ('waive_company', '344057554642', NULL, 'hardware', 'Signed Sept, hardware free (Boba Beast)'),
  ('waive_company', '345713115897', NULL, 'hardware', 'Signed Sept, hardware free (Habibi''s Hot Chicken - Chino Hills)'),
  ('waive_company', '347402090184', NULL, 'hardware', 'Signed Sept, hardware free (Nosy Neighbors Coffee)'),
  -- Alex's deals
  ('waive_company', '303399945951', NULL, 'hardware', 'Alex''s deal (Crazy Pita - Henderson/District)'),
  ('waive_company', '313722836696', NULL, 'hardware', 'Alex''s deal (Tacos El Compa Taqueria)'),
  ('waive_company', '319161637614', NULL, 'hardware', 'Alex''s deal (Crazy Pita - Downtown Summerlin)'),
  ('waive_company', '357681122020', NULL, 'hardware', 'Kiosk discounted by Alex (Underdogs Cantina)'),
  -- Hardware billed through a Monthly Hardware Payment deal
  ('waive_company', '304186050279', NULL, 'hardware', 'Hardware covered by Monthly Hardware Payment deal (Ah Huevo! - Pleasanton)'),
  ('waive_company', '349444520677', NULL, 'hardware', 'Hardware covered by Monthly Hardware Payment deal (Tulum Mexican Restaurant - San Jose)'),
  -- Exclusion
  ('exclude_company', '343221575393', NULL, NULL, 'Already paid in October (Baba''s Cuisine)'),
  -- Plan override: the Marketing Platform deal carries all the hardware; the later All-in-One deal has none
  ('plan_override', '344355849939', 'marketing_only', NULL, NULL),
  -- Flagged for review, left as computed
  ('flag', '353846376154', NULL, NULL, 'Alex, Steve and Jason''s joint deal: free hardware may be waived from commission. Also in the October export; kept by decision (Mom''s Biryani)'),
  ('flag', '359272020681', NULL, NULL, 'Alex may have been involved (multi-location) (La Dona Taqueria - Corral Hollow Rd.)'),
  ('flag', '347865930475', NULL, NULL, 'Company may have churned, to confirm with Alex (K&K Donuts)'),
  ('flag', '348609900252', NULL, NULL, 'Marketing Only that may add online ordering; the free kiosk was declined (Urban Matcha - Castro Valley)')
) AS v(kind, company_id, plan, scope, reason)
WHERE NOT EXISTS (SELECT 1 FROM "commission_adjustments" WHERE "created_by" = 'seed');
