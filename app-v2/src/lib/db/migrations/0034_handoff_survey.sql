-- "Stage 1: Sales handoff" pre-onboarding survey (2026-12-03, product owner).
-- One jsonb blob per application, written only by actions/handoffSurvey.ts.
-- Additive and nullable: null = no survey started, so every existing row is unchanged.
ALTER TABLE "merchant_applications" ADD COLUMN IF NOT EXISTS "handoff_survey" jsonb;
