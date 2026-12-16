-- The onboarding (OB) call booked from EasyOB (2026-12-15). One jsonb blob per
-- application, written only by actions/obCall.ts.
-- Additive and nullable: null = no call booked, so every existing row is unchanged.
ALTER TABLE "merchant_applications" ADD COLUMN IF NOT EXISTS "ob_call" jsonb;
