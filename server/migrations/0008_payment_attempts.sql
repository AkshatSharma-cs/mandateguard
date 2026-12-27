-- Null phases are legacy records. Never infer an unsent operation from them.
ALTER TABLE checkout_idempotency
  ADD COLUMN order_phase text CHECK (order_phase IN ('RESERVED','DISPATCHING','UNKNOWN','UNSENT','REJECTED','RECEIVED','CONFIRMED')),
  ADD COLUMN capture_phase text CHECK (capture_phase IN ('RESERVED','DISPATCHING','UNKNOWN','UNSENT','REJECTED','CONFIRMED')),
  ADD COLUMN capture_attempt uuid,
  ADD CONSTRAINT capture_phase_owner CHECK (capture_phase IS NULL OR capture_attempt IS NOT NULL);

-- Different approvals for one proposal must not open parallel orders.
CREATE UNIQUE INDEX checkout_one_order_per_proposal
  ON checkout_idempotency(owner_id, proposal_id) WHERE status <> 'FAILED';
