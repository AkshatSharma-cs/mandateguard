-- Audit hashes include owner_id; SET NULL on user deletion would invalidate old hashes.
ALTER TABLE audit_events DROP CONSTRAINT audit_events_owner_id_fkey;
