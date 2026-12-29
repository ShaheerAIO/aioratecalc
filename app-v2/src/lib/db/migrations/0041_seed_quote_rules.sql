-- Quote rules are settings-only (2026-12-22, product owner: an admin ticked
-- "Discountable" on a plan fee and nothing changed). Two rules that were
-- hardcoded in quoting.ts became plain defaults, so this writes today's
-- behaviour onto the saved row; without it, a row an admin has already saved
-- would lose them. Data only, additive and idempotent: it touches only the
-- ACTIVE quote_limit_policy row, never removes a value, and never overwrites
-- a non-NULL setting.
--   * The four plan lines were never discountable (a refusal in
--     adjustmentBlockers). They now come from non_discountable.
--   * Onsite Installation and System Onboarding and Training had no discount
--     cap and no approval (a branch in discountCapFor). They now carry 100 in
--     discount_caps, which the settings page shows as "Any".
--
-- Ids used below:
--   343373224660  Mega Kiosk Loaner
--   335279520445  All-in-One (Order & Pay only)      (plan line)
--   335283119838  All-in-One Platform                 (plan line)
--   332609247965  AIO Marketing Platform              (plan line)
--   343582047937  AIO Marketing Partial Ordering      (plan line)
--   223452690133  Onsite Installation
--   223152695032  System Onboarding and Training
-- hidden_products (defaultHiddenProducts() in quoting.ts, copied exactly):
--   332793212658  Marketing Kit - 27" Kiosk           (retired, every plan)
--   332617109238  Marketing Kit - Mega Kiosk          (retired, every plan)
--   343579167454  Kiosk Ordering                      (retired, every plan)
--   343374665412  Online Ordering                     (Order & Pay, All-in-One)
--   260674226888  Mega Kiosk (Marketing Only)         (Order & Pay)
--   333275576048  Website                             (Order & Pay)
--   343373224660  Mega Kiosk Loaner                   (Order & Pay)
--   335279520447  AIO Tableside POS                   (Order & Pay)
--   276751313619  Orders Hub Tablet                   (every plan, unless show_tablets)
--   276754193118  Clock in Tablet                     (every plan, unless show_tablets)

-- 1. No active row yet: insert one holding every default in code
--    (DEFAULT_UNIT_CAPS, DEFAULT_DISCOUNT_CAPS, 90 days, tablets hidden,
--    defaultHiddenProducts(false), NEVER_DISCOUNTED_PRODUCT_IDS).
INSERT INTO "quote_limit_policy"
  ("unit_caps", "discount_caps", "max_billing_delay_days", "show_tablets", "hidden_products", "non_discountable")
SELECT
  '{"333275576048":1,"338690209525":1,"217445755632":10,"223452690130":10,"318736467644":10,"223511653105":20,"260674226888":6,"222497165009":6,"223519571666":6,"335279520447":20,"223511653101":10,"223452690132":10,"223511653104":10,"250458906315":10,"222497165011":10,"223511653103":10,"276751313619":20,"276754193118":20,"332617109238":6,"332793212658":6,"343373224660":6,"343374665412":1,"343579168455":1}'::jsonb,
  '{"223452690133":100,"223152695032":100}'::jsonb,
  90,
  false,
  '{"332793212658":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"332617109238":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"343579167454":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"343374665412":["order_pay_only","all_in_one"],"260674226888":["order_pay_only"],"333275576048":["order_pay_only"],"343373224660":["order_pay_only"],"335279520447":["order_pay_only"],"276751313619":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"276754193118":["all_in_one","order_pay_only","marketing_partial","marketing_only"]}'::jsonb,
  '["343373224660","335279520445","335283119838","332609247965","343582047937"]'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM "quote_limit_policy" WHERE "is_active" = true);
--> statement-breakpoint

-- 2. Visibility never saved: write the default for the row's own tablet switch.
UPDATE "quote_limit_policy"
SET "hidden_products" = CASE WHEN "show_tablets"
  THEN '{"332793212658":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"332617109238":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"343579167454":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"343374665412":["order_pay_only","all_in_one"],"260674226888":["order_pay_only"],"333275576048":["order_pay_only"],"343373224660":["order_pay_only"],"335279520447":["order_pay_only"]}'::jsonb
  ELSE '{"332793212658":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"332617109238":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"343579167454":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"343374665412":["order_pay_only","all_in_one"],"260674226888":["order_pay_only"],"333275576048":["order_pay_only"],"343373224660":["order_pay_only"],"335279520447":["order_pay_only"],"276751313619":["all_in_one","order_pay_only","marketing_partial","marketing_only"],"276754193118":["all_in_one","order_pay_only","marketing_partial","marketing_only"]}'::jsonb
END
WHERE "is_active" = true AND "hidden_products" IS NULL;
--> statement-breakpoint

-- 3. "Can't be discounted" never saved: the new default (Loaner + four plan lines).
UPDATE "quote_limit_policy"
SET "non_discountable" = '["343373224660","335279520445","335283119838","332609247965","343582047937"]'::jsonb
WHERE "is_active" = true AND "non_discountable" IS NULL;
--> statement-breakpoint

-- 4. A saved list: append any plan line it lacks. They were always refused,
--    so this keeps them refused; an admin's other choices stay as they are.
UPDATE "quote_limit_policy"
SET "non_discountable" = "non_discountable" || COALESCE((
  SELECT jsonb_agg(p.id)
  FROM jsonb_array_elements_text('["335279520445","335283119838","332609247965","343582047937"]'::jsonb) AS p(id)
  WHERE NOT ("quote_limit_policy"."non_discountable" @> jsonb_build_array(p.id))
), '[]'::jsonb)
WHERE "is_active" = true AND jsonb_typeof("non_discountable") = 'array';
--> statement-breakpoint

-- 5. Install and training: 100 ("Any") only where the key is absent. The right
--    side of || wins, so a cap an admin already set is kept.
UPDATE "quote_limit_policy"
SET "discount_caps" = '{"223452690133":100,"223152695032":100}'::jsonb || "discount_caps"
WHERE "is_active" = true AND jsonb_typeof("discount_caps") = 'object';
