-- Phase 5.5 WP-3 (decision D5.5-10): audit events are append-only at the database level for ordinary sessions.
-- A row trigger rejects UPDATE and DELETE on "AuditEvent". INSERT is unaffected, and no existing row is touched.
-- TRUNCATE is a statement-level operation and is NOT blocked (the test helper `wipe` truncates between tests).
-- This is not tamper-proofing: a privileged operator (table owner, superuser) can still disable or drop the trigger,
-- truncate the table or restore a backup.
-- Rollback (manual, test database first):
--   DROP TRIGGER "AuditEvent_append_only" ON "AuditEvent";
--   DROP FUNCTION "audit_event_append_only"();
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261109100000_audit_event_append_only';
CREATE FUNCTION "audit_event_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit events are append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "AuditEvent_append_only"
  BEFORE UPDATE OR DELETE ON "AuditEvent"
  FOR EACH ROW EXECUTE FUNCTION "audit_event_append_only"();
