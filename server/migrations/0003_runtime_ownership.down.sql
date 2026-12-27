DROP INDEX users_email_case_insensitive_uq;
ALTER TABLE evaluations ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE proposals ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE mandates ALTER COLUMN owner_id DROP NOT NULL;
