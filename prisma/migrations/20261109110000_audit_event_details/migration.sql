-- Phase 5.5 WP-8 (decision D5.5-15): the export parameters of an `audit.exported` event.
-- Additive and nullable: every existing row stays NULL and unchanged; no data is rewritten. Adding a column is not a
-- row UPDATE, so the append-only trigger (20261109100000) is unaffected.
-- Written ONLY by `audit.exported`, with the fixed shape { v, from, to, timeZone, filters: { category, action, actor, subject } }.
-- Rollback (manual, test database first):
--   ALTER TABLE "AuditEvent" DROP COLUMN "details";
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261109110000_audit_event_details';
ALTER TABLE "AuditEvent" ADD COLUMN "details" JSONB;
