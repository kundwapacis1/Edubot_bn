-- Phase 5.4 WP-1 (T5.4-3): an organization's IANA time zone for report period boundaries.
-- Additive: every existing organization gets 'UTC' (no verified organization time zone exists in the system); no other
-- column or row is changed. Rollback (manual): ALTER TABLE "Organization" DROP COLUMN "timeZone";
ALTER TABLE "Organization" ADD COLUMN "timeZone" VARCHAR(64) NOT NULL DEFAULT 'UTC';
