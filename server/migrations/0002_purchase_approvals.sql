ALTER TABLE proposals ADD CONSTRAINT proposals_id_owner_unique UNIQUE(proposal_id, owner_id);
CREATE TABLE purchase_approvals (
  approval_id uuid PRIMARY KEY,
  proposal_id text NOT NULL,
  owner_id uuid NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  mandate_version integer NOT NULL CHECK(mandate_version > 0),
  snapshot jsonb NOT NULL,
  snapshot_sha256 char(64) NOT NULL,
  status text NOT NULL CHECK(status IN ('PENDING','APPROVED','REJECTED','EXPIRED','CONSUMED','INVALIDATED')),
  idempotency_key text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  UNIQUE(owner_id, idempotency_key),
  FOREIGN KEY(proposal_id, owner_id) REFERENCES proposals(proposal_id, owner_id)
);
CREATE INDEX purchase_approvals_owner_created_idx ON purchase_approvals(owner_id, created_at DESC);
CREATE INDEX purchase_approvals_pending_expiry_idx ON purchase_approvals(expires_at) WHERE status='PENDING';
