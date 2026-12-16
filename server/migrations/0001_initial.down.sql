-- Manual rollback only. This removes all MandateGuard PostgreSQL data.
DROP TABLE legacy_archive, rate_limit_buckets, audit_events, evaluations, proposals,
  mandates, auth_sessions, workspace_members, workspaces, users CASCADE;
