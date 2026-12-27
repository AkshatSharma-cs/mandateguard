-- Only the migration owner has access by default. Provision the platform writer separately.
CREATE DOMAIN registry_seller_identity AS text CHECK (
  length(VALUE) BETWEEN 3 AND 200 AND VALUE !~ '[[:space:]/\\]'
  AND VALUE !~* '^(store|external|provider|model|synthetic|domain):'
  AND VALUE !~* '^[a-f0-9]{32,}$' AND VALUE !~* '^[a-z0-9-]+(\.[a-z0-9-]+)+$'
);

CREATE TABLE website_registry (
  registry_key text NOT NULL CHECK (registry_key ~ '[^[:space:]]' AND length(registry_key) <= 200),
  version integer NOT NULL CHECK (version > 0),
  scope text NOT NULL CHECK (scope IN ('demo', 'external')),
  host text NOT NULL CHECK (length(host) <= 253
    AND host COLLATE "C" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
    AND host !~ '\.[0-9]+$'),
  operator_id registry_seller_identity NOT NULL,
  listing_type text NOT NULL CHECK (listing_type IN ('direct_retailer', 'marketplace')),
  action text NOT NULL CHECK (action IN ('create', 'renew', 'revoke', 'supersede')),
  status text NOT NULL CHECK (status IN ('verified', 'revoked')),
  source_class text NOT NULL CHECK (source_class IN ('owner_registry', 'independent_registry')),
  verification_source text NOT NULL CHECK (verification_source ~ '[^[:space:]]'),
  authority text NOT NULL CHECK (authority ~ '[^[:space:]]'),
  evidence_ref text NOT NULL CHECK (evidence_ref ~ '[^[:space:]]'),
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL,
  verified_at timestamptz NOT NULL,
  review_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  previous_version integer,
  supersedes_version integer,
  audit_id bigint NOT NULL UNIQUE REFERENCES audit_events(id),
  PRIMARY KEY (registry_key, version),
  CHECK (isfinite(observed_at) AND isfinite(recorded_at) AND observed_at <= verified_at
    AND verified_at <= recorded_at AND verified_at < review_at AND review_at <= expires_at
    AND expires_at <= verified_at + interval '720 hours'),
  CHECK ((status = 'revoked') = (action = 'revoke')),
  CHECK ((action = 'create') = (version = 1)),
  CHECK (previous_version IS NOT DISTINCT FROM CASE WHEN version > 1 THEN version - 1 END),
  CHECK (supersedes_version IS NOT DISTINCT FROM CASE WHEN action = 'supersede' THEN version - 1 END),
  FOREIGN KEY (registry_key, previous_version) REFERENCES website_registry(registry_key, version),
  FOREIGN KEY (registry_key, supersedes_version) REFERENCES website_registry(registry_key, version),
  UNIQUE (registry_key, version, scope, host, operator_id, listing_type),
  FOREIGN KEY (registry_key, previous_version, scope, host, operator_id, listing_type)
    REFERENCES website_registry(registry_key, version, scope, host, operator_id, listing_type),
  UNIQUE (registry_key, version, scope)
);
CREATE UNIQUE INDEX website_registry_identity ON website_registry (scope, host) WHERE version = 1;
REVOKE ALL ON website_registry FROM PUBLIC;

CREATE TABLE seller_registry (
  registry_key text NOT NULL CHECK (registry_key ~ '[^[:space:]]' AND length(registry_key) <= 200),
  version integer NOT NULL CHECK (version > 0),
  scope text NOT NULL CHECK (scope IN ('demo', 'external')),
  provider text NOT NULL CHECK (provider COLLATE "C" ~ '^[a-z][a-z0-9_-]{0,62}$'),
  provider_seller_id text NOT NULL CHECK (length(provider_seller_id) BETWEEN 1 AND 512
    AND provider_seller_id !~ '[[:space:]]'),
  seller_id registry_seller_identity NOT NULL,
  website_key text NOT NULL CHECK (website_key <> registry_key),
  website_version integer NOT NULL,
  action text NOT NULL CHECK (action IN ('create', 'renew', 'revoke', 'supersede')),
  status text NOT NULL CHECK (status IN ('verified', 'revoked')),
  source_class text NOT NULL CHECK (source_class IN ('owner_registry', 'independent_registry')),
  verification_source text NOT NULL CHECK (verification_source ~ '[^[:space:]]'),
  authority text NOT NULL CHECK (authority ~ '[^[:space:]]'),
  evidence_ref text NOT NULL CHECK (evidence_ref ~ '[^[:space:]]'),
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL,
  verified_at timestamptz NOT NULL,
  review_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  previous_version integer,
  supersedes_version integer,
  audit_id bigint NOT NULL UNIQUE REFERENCES audit_events(id),
  PRIMARY KEY (registry_key, version),
  CHECK (isfinite(observed_at) AND isfinite(recorded_at) AND observed_at <= verified_at
    AND verified_at <= recorded_at AND verified_at < review_at AND review_at <= expires_at
    AND expires_at <= verified_at + interval '168 hours'),
  CHECK ((status = 'revoked') = (action = 'revoke')),
  CHECK ((action = 'create') = (version = 1)),
  CHECK (previous_version IS NOT DISTINCT FROM CASE WHEN version > 1 THEN version - 1 END),
  CHECK (supersedes_version IS NOT DISTINCT FROM CASE WHEN action = 'supersede' THEN version - 1 END),
  FOREIGN KEY (registry_key, previous_version) REFERENCES seller_registry(registry_key, version),
  FOREIGN KEY (registry_key, supersedes_version) REFERENCES seller_registry(registry_key, version),
  FOREIGN KEY (website_key, website_version, scope) REFERENCES website_registry(registry_key, version, scope),
  UNIQUE (registry_key, version, scope, provider, provider_seller_id, seller_id, website_key),
  FOREIGN KEY (registry_key, previous_version, scope, provider, provider_seller_id, seller_id, website_key)
    REFERENCES seller_registry(registry_key, version, scope, provider, provider_seller_id, seller_id, website_key)
);
CREATE UNIQUE INDEX seller_registry_identity ON seller_registry (scope, provider, provider_seller_id) WHERE version = 1;
REVOKE ALL ON seller_registry FROM PUBLIC;
CREATE UNIQUE INDEX seller_registry_stable_id ON seller_registry(scope, seller_id) WHERE version = 1;
CREATE INDEX seller_registry_website ON seller_registry(website_key, website_version);

CREATE FUNCTION guard_registry_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prior_status text;
  prior_time timestamptz;
  prior_recorded timestamptz;
  site website_registry%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Registry history is append-only' USING ERRCODE = '55000';
  END IF;
  NEW.recorded_at := clock_timestamp();
  IF NEW.observed_at > NEW.recorded_at THEN
    RAISE EXCEPTION 'Future registry timestamps';
  END IF;
  IF NEW.version > 1 THEN
    EXECUTE format('SELECT status, verified_at, recorded_at FROM %I.%I WHERE registry_key=$1 AND version=$2',
      TG_TABLE_SCHEMA, TG_TABLE_NAME) INTO prior_status, prior_time, prior_recorded
      USING NEW.registry_key, NEW.previous_version;
    IF prior_status IS NULL OR (prior_status = 'revoked' AND
      (NEW.action <> 'supersede' OR NEW.observed_at <= prior_recorded))
      OR NEW.verified_at < prior_time THEN
      RAISE EXCEPTION 'Invalid registry transition';
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'seller_registry' THEN
    SELECT * INTO site FROM website_registry WHERE registry_key = NEW.website_key
      ORDER BY version DESC LIMIT 1;
    IF NEW.action <> 'revoke' AND (site.version IS DISTINCT FROM NEW.website_version
      OR site.status <> 'verified' OR site.review_at <= clock_timestamp()
      OR (site.listing_type = 'direct_retailer' AND site.operator_id <> NEW.seller_id)) THEN
      RAISE EXCEPTION 'Invalid website binding';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM audit_events WHERE id = NEW.audit_id AND chain_id = 'system'
    AND chain_version = 2 AND owner_id IS NULL AND actor = NEW.authority
    AND event_type = 'REGISTRY_CHANGE' AND payload->>'registry' = TG_TABLE_NAME
    AND (payload->'record') - ARRAY['observed_at','verified_at','review_at','expires_at']
      = to_jsonb(NEW) - ARRAY['audit_id','recorded_at','observed_at','verified_at','review_at','expires_at']
    AND (payload #>> '{record,observed_at}')::timestamptz = NEW.observed_at
    AND (payload #>> '{record,verified_at}')::timestamptz = NEW.verified_at
    AND (payload #>> '{record,review_at}')::timestamptz = NEW.review_at
    AND (payload #>> '{record,expires_at}')::timestamptz = NEW.expires_at) THEN
    RAISE EXCEPTION 'Missing corresponding platform audit event';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER website_registry_guard BEFORE INSERT OR UPDATE OR DELETE ON website_registry
  FOR EACH ROW EXECUTE FUNCTION guard_registry_version();
CREATE TRIGGER website_registry_no_truncate BEFORE TRUNCATE ON website_registry
  FOR EACH STATEMENT EXECUTE FUNCTION guard_registry_version();
CREATE TRIGGER seller_registry_guard BEFORE INSERT OR UPDATE OR DELETE ON seller_registry
  FOR EACH ROW EXECUTE FUNCTION guard_registry_version();
CREATE TRIGGER seller_registry_no_truncate BEFORE TRUNCATE ON seller_registry
  FOR EACH STATEMENT EXECUTE FUNCTION guard_registry_version();

-- Choose the head before checking validity. Expose only the fields needed for exact resolution.
CREATE VIEW registry_eligibility AS
WITH sites AS (SELECT DISTINCT ON (registry_key) * FROM website_registry ORDER BY registry_key, version DESC),
sellers AS (SELECT DISTINCT ON (registry_key) * FROM seller_registry ORDER BY registry_key, version DESC)
SELECT w.scope, w.host, w.listing_type, w.operator_id, s.provider, s.provider_seller_id, s.seller_id,
  w.registry_key AS website_registry_key, w.version AS website_registry_version,
  s.registry_key AS seller_registry_key, s.version AS seller_registry_version
FROM sites w JOIN sellers s ON (s.website_key,s.website_version,s.scope) = (w.registry_key,w.version,w.scope)
WHERE w.status = 'verified' AND s.status = 'verified'
  AND w.verified_at <= statement_timestamp() AND s.verified_at <= statement_timestamp()
  AND w.review_at > statement_timestamp() AND s.review_at > statement_timestamp()
  AND w.expires_at > statement_timestamp() AND s.expires_at > statement_timestamp();
REVOKE ALL ON registry_eligibility FROM PUBLIC;
