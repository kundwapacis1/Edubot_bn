-- Phase 5.3 WP-1: an audit event can name a related subject (e.g. the class of an enrollment change).
-- Additive and nullable: every existing row stays valid (NULL) and unchanged. No data is rewritten.
-- Rollback (manual): ALTER TABLE "AuditEvent" DROP COLUMN "relatedEntityId";
ALTER TABLE "AuditEvent" ADD COLUMN "relatedEntityId" TEXT;
