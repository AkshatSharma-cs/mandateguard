-- Manual rollback for 0005_purchase_authorization_integrity.sql.
DROP TRIGGER IF EXISTS trg_audit_events_append_only ON audit_events;
DROP FUNCTION IF EXISTS prevent_audit_event_mutation();
DROP INDEX IF EXISTS audit_events_chain_lookup_idx;
DROP INDEX IF EXISTS audit_events_chain_seq_uq;
ALTER TABLE audit_events
  DROP COLUMN IF EXISTS chain_version,
  DROP COLUMN IF EXISTS chain_seq,
  DROP COLUMN IF EXISTS chain_id;

DROP TABLE IF EXISTS checkout_idempotency;

DROP TRIGGER IF EXISTS trg_purchase_approvals_immutable ON purchase_approvals;
DROP FUNCTION IF EXISTS prevent_purchase_approval_mutation();
DROP TABLE IF EXISTS approval_states;
DROP INDEX IF EXISTS purchase_approvals_mandate_version_idx;
DROP INDEX IF EXISTS purchase_approvals_proposal_idx;
ALTER TABLE purchase_approvals
  DROP CONSTRAINT IF EXISTS purchase_approvals_mandate_owner_fk,
  DROP COLUMN IF EXISTS hmac_key_id,
  DROP COLUMN IF EXISTS snapshot_hmac,
  DROP COLUMN IF EXISTS evaluation_id,
  DROP COLUMN IF EXISTS proposal_version,
  DROP COLUMN IF EXISTS mandate_id;

DROP INDEX IF EXISTS mandates_id_owner_version_idx;
ALTER TABLE proposals DROP COLUMN IF EXISTS version;
