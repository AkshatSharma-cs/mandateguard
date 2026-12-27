CREATE UNIQUE INDEX checkout_provider_order ON checkout_idempotency(paypal_order_id);
ALTER TABLE checkout_idempotency
  ADD COLUMN provider_capture_id text UNIQUE,
  ADD COLUMN provider_state text CHECK (provider_state IN
    ('APPROVED','PENDING','FAILED','COMPLETED','PARTIALLY_REFUNDED','REFUNDED','REVERSED'));

CREATE TABLE paypal_webhook_events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  order_id text NOT NULL REFERENCES checkout_idempotency(paypal_order_id) ON DELETE CASCADE,
  processed_at timestamptz NOT NULL DEFAULT now()
);
