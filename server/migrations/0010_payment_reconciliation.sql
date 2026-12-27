-- Delivery receipts are final. Unresolved provider reads remain retryable.
ALTER TABLE checkout_idempotency
  ADD COLUMN reconciliation_pending text[] NOT NULL DEFAULT '{}',
  ADD COLUMN financial_discrepancy jsonb,
  ADD COLUMN refunded_cents bigint NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0);

-- Capture IDs are unique across all attempts, and therefore bind the order and owner.
CREATE TABLE paypal_refunds (
  refund_id text PRIMARY KEY,
  capture_id text NOT NULL REFERENCES checkout_idempotency(provider_capture_id) ON DELETE CASCADE,
  currency text NOT NULL CHECK (currency = 'USD'),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  status text NOT NULL CHECK (status IN ('PENDING','COMPLETED','FAILED','CANCELLED'))
);
CREATE INDEX paypal_refunds_capture ON paypal_refunds(capture_id);
