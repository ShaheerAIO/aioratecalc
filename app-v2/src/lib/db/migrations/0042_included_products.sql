-- Plan-included products (2026-12-29): productId -> the plans on which ONE
-- unit of it is included free (management: the Website free on MPO as part of
-- the bundle). NULL = never saved: the code default applies
-- (DEFAULT_INCLUDED_PRODUCTS in quoting.ts, the Website on All-in-One).
ALTER TABLE "quote_limit_policy" ADD COLUMN IF NOT EXISTS "included_products" jsonb;
