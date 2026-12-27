-- Milestone 3: Purchase Authorization Integrity
-- Adds proposal versioning, immutable HMAC-authenticated approval snapshots,
-- separated mutable approval state, idempotent checkout records, and per-chain
-- tamper-evident audit trails while preserving legacy audit records.

-- 1. Proposal versioning for exact snapshot binding.
ALTER TABLE proposals
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK (version > 0);

CREATE INDEX IF NOT EXISTS mandates_id_owner_version_idx ON mandates(mandate_id, owner_id, version);

-- 2. Extend purchase_approvals as the immutable snapshot table.
ALTER TABLE purchase_approvals
  ADD COLUMN IF NOT EXISTS mandate_id text,
  ADD COLUMN IF NOT EXISTS proposal_version integer NOT NULL DEFAULT 1 CHECK (proposal_version > 0),
  ADD COLUMN IF NOT EXISTS evaluation_id text,
  ADD COLUMN IF NOT EXISTS snapshot_hmac char(64),
  ADD COLUMN IF NOT EXISTS hmac_key_id text;

-- Backfill mandate_id from proposals for any pre-existing rows created under migration 0002.
UPDATE purchase_approvals pa
SET mandate_id = p.mandate_id
FROM proposals p
WHERE pa.mandate_id IS NULL
  AND p.proposal_id = pa.proposal_id
  AND p.owner_id = pa.owner_id;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM purchase_approvals WHERE mandate_id IS NULL) THEN
    ALTER TABLE purchase_approvals ALTER COLUMN mandate_id SET NOT NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'purchase_approvals_mandate_owner_fk'
  ) THEN
    ALTER TABLE purchase_approvals
      ADD CONSTRAINT purchase_approvals_mandate_owner_fk
      FOREIGN KEY (mandate_id, owner_id) REFERENCES mandates(mandate_id, owner_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS purchase_approvals_proposal_idx ON purchase_approvals(proposal_id, owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS purchase_approvals_mandate_version_idx ON purchase_approvals(mandate_id, owner_id, mandate_version);

-- Separate mutable lifecycle / single-use consumption state from immutable snapshots.
CREATE TABLE IF NOT EXISTS approval_states (
  approval_id uuid PRIMARY KEY REFERENCES purchase_approvals(approval_id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('ACTIVE','CONSUMING','CONSUMED','REVOKED','EXPIRED','INVALIDATED')),
  consumed_at timestamptz,
  consumed_by_key text,
  revoked_at timestamptz,
  revocation_reason text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS approval_states_owner_status_idx ON approval_states(owner_id, status);

-- Backfill approval_states for any pre-existing rows from migration 0002.
INSERT INTO approval_states(approval_id, owner_id, status, consumed_at, version, updated_at)
SELECT
  approval_id,
  owner_id,
  CASE status
    WHEN 'CONSUMED' THEN 'CONSUMED'
    WHEN 'REJECTED' THEN 'REVOKED'
    WHEN 'EXPIRED' THEN 'EXPIRED'
    WHEN 'INVALIDATED' THEN 'INVALIDATED'
    ELSE 'ACTIVE'
  END,
  consumed_at,
  version,
  COALESCE(consumed_at, approved_at, created_at)
FROM purchase_approvals
ON CONFLICT (approval_id) DO NOTHING;

-- Enforce snapshot immutability at the database level.
CREATE OR REPLACE FUNCTION prevent_purchase_approval_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'purchase_approvals records are immutable'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_purchase_approvals_immutable ON purchase_approvals;
CREATE TRIGGER trg_purchase_approvals_immutable
  BEFORE UPDATE ON purchase_approvals
  FOR EACH ROW
  EXECUTE FUNCTION prevent_purchase_approval_mutation();

-- 3. Persistent idempotent checkout records.
CREATE TABLE IF NOT EXISTS checkout_idempotency (
  idempotency_id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  approval_id uuid REFERENCES purchase_approvals(approval_id) ON DELETE CASCADE,
  proposal_id text NOT NULL,
  request_fingerprint char(64) NOT NULL,
  status text NOT NULL CHECK (status IN ('STARTED','ORDER_CREATED','COMPLETED','FAILED')),
  paypal_order_id text,
  response_status integer,
  response_body jsonb,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, idempotency_key)
);

-- Enforce at the database level that at most one active/completed checkout
-- operation may exist for a given approval, even across distinct keys.
CREATE UNIQUE INDEX IF NOT EXISTS checkout_idempotency_approval_active_uq
  ON checkout_idempotency(approval_id)
  WHERE approval_id IS NOT NULL AND status IN ('STARTED','ORDER_CREATED','COMPLETED');

CREATE INDEX IF NOT EXISTS checkout_idempotency_proposal_idx
  ON checkout_idempotency(proposal_id, owner_id, created_at DESC);

-- 4. Per-chain partitioned, tamper-evident audit trail.
-- Legacy rows remain chain_version = 1 with NULL chain_id/chain_seq.
-- New rows use chain_version = 2 with chain_id = 'user:<uuid>' or 'system'.
ALTER TABLE audit_events
  ADD COLUMN IF NOT EXISTS chain_id text,
  ADD COLUMN IF NOT EXISTS chain_seq bigint,
  ADD COLUMN IF NOT EXISTS chain_version integer NOT NULL DEFAULT 1 CHECK (chain_version IN (1, 2));

CREATE UNIQUE INDEX IF NOT EXISTS audit_events_chain_seq_uq
  ON audit_events(chain_id, chain_seq)
  WHERE chain_id IS NOT NULL AND chain_seq IS NOT NULL;

CREATE INDEX IF NOT EXISTS audit_events_chain_lookup_idx
  ON audit_events(chain_version, chain_id, chain_seq);

CREATE OR REPLACE FUNCTION prevent_audit_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_events records are append-only'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_events_append_only ON audit_events;
CREATE TRIGGER trg_audit_events_append_only
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_event_mutation();
