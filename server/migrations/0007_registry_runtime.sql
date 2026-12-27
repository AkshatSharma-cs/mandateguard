-- Eligibility still chooses the heads before applying either deadline.
CREATE VIEW registry_runtime AS
SELECT e.*, w.verified_at AS website_verified_at, w.review_at AS website_review_at,
  w.source_class AS website_source_class, w.evidence_hash AS website_hash,
  s.verified_at AS seller_verified_at, s.review_at AS seller_review_at,
  s.source_class AS seller_source_class, s.evidence_hash AS seller_hash
FROM registry_eligibility e
JOIN website_registry w ON (w.registry_key,w.version)=(e.website_registry_key,e.website_registry_version)
JOIN seller_registry s ON (s.registry_key,s.version)=(e.seller_registry_key,e.seller_registry_version);
REVOKE ALL ON registry_runtime FROM PUBLIC;
