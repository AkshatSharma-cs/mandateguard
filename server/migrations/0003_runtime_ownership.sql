-- Runtime records must be owned by an authenticated user. Refuse ambiguous historical rows.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM mandates WHERE owner_id IS NULL)
    OR EXISTS (SELECT 1 FROM proposals WHERE owner_id IS NULL)
    OR EXISTS (SELECT 1 FROM evaluations WHERE owner_id IS NULL) THEN
    RAISE EXCEPTION 'Unowned active records exist; archive or explicitly map them before enforcing tenant ownership';
  END IF;
END $$;
ALTER TABLE mandates ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE proposals ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE evaluations ALTER COLUMN owner_id SET NOT NULL;
CREATE UNIQUE INDEX users_email_case_insensitive_uq ON users(lower(email));
