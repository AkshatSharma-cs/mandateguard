-- Roll back only an unused installation. Preserve all recorded history.
DO $$
BEGIN
  LOCK TABLE website_registry, seller_registry IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT FROM website_registry) OR EXISTS (SELECT FROM seller_registry) THEN
    RAISE EXCEPTION 'Cannot drop populated registry history';
  END IF;
  DROP VIEW registry_eligibility;
  DROP TABLE seller_registry;
  DROP TABLE website_registry;
  DROP FUNCTION guard_registry_version();
  DROP DOMAIN registry_seller_identity;
END;
$$;
