-- Quote limits made fully admin-editable (2026-12-21, product owner: "People
-- should not have to ask me to ask you to change stuff"). Two lists that lived
-- in code move onto the policy row:
--   hidden_products  : productId -> the plans whose picker doesn't offer it
--                      (was RETIRED_PICK_PRODUCT_IDS, PLAN_HIDDEN_PICK_PRODUCT_IDS
--                      and the show_tablets switch)
--   non_discountable : productIds a rep may never discount
--                      (was NEVER_DISCOUNTED_PRODUCT_IDS)
-- Additive and nullable: NULL means "never saved", and the code defaults apply,
-- so nothing changes until an admin saves the page.
ALTER TABLE "quote_limit_policy" ADD COLUMN IF NOT EXISTS "hidden_products" jsonb;
ALTER TABLE "quote_limit_policy" ADD COLUMN IF NOT EXISTS "non_discountable" jsonb;
