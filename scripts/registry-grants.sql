-- Run as migration owner with psql -v schema=... -v runtime=... -v writer=...
BEGIN;
SET LOCAL search_path TO :"schema";
REVOKE CREATE ON SCHEMA :"schema" FROM PUBLIC;
GRANT USAGE ON SCHEMA :"schema" TO :"runtime", :"writer";
GRANT SELECT ON registry_runtime TO :"runtime", :"writer";
GRANT SELECT, INSERT ON website_registry, seller_registry TO :"writer";
GRANT SELECT, INSERT ON audit_events TO :"runtime", :"writer";
GRANT USAGE ON SEQUENCE audit_events_id_seq TO :"runtime", :"writer";
GRANT SELECT (event_id), INSERT (event_id, event_type, order_id) ON paypal_webhook_events TO :"runtime";
GRANT SELECT, INSERT, UPDATE (status) ON paypal_refunds TO :"runtime";
GRANT UPDATE (email,password_hash,guest_expires_at) ON users TO :"runtime";
GRANT SELECT, INSERT ON users, workspaces, workspace_members, purchase_approvals TO :"runtime";
GRANT SELECT, INSERT, UPDATE ON auth_sessions, mandates, proposals, evaluations,
  approval_states, checkout_idempotency TO :"runtime";
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_buckets TO :"runtime";
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
-- Keep historical system records in place. The writer must see their chain head.
DROP POLICY IF EXISTS platform_audit ON audit_events;
DROP POLICY IF EXISTS runtime_audit ON audit_events;
DROP POLICY IF EXISTS runtime_audit_insert ON audit_events;
CREATE POLICY platform_audit ON audit_events TO :"writer"
  USING (chain_id='system' AND owner_id IS NULL)
  WITH CHECK (chain_id='system' AND owner_id IS NULL AND chain_version=2 AND chain_seq > 0
    AND event_type='REGISTRY_CHANGE' AND actor=current_user);
CREATE POLICY runtime_audit ON audit_events FOR SELECT TO :"runtime"
  USING (chain_id IS DISTINCT FROM 'system' AND event_type <> 'REGISTRY_CHANGE');
CREATE POLICY runtime_audit_insert ON audit_events FOR INSERT TO :"runtime"
  WITH CHECK (chain_version=2 AND chain_seq > 0 AND event_type <> 'REGISTRY_CHANGE'
    AND chain_id=CASE WHEN owner_id IS NULL THEN 'application' ELSE 'user:' || owner_id::text END);
COMMIT;
