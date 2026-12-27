ALTER TABLE audit_events ADD CONSTRAINT audit_events_owner_id_fkey
  FOREIGN KEY(owner_id) REFERENCES users(user_id) ON DELETE RESTRICT;
