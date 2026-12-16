# MandateGuard architecture and migration boundary

## Current request path

```mermaid
flowchart LR
  Browser[React web app] -->|HttpOnly session + CSRF header| Express[Express API]
  Express --> Auth[Session and workspace checks]
  Auth --> Scope[Async request identity]
  Scope --> SQLite[(SQLite local database)]
  Express --> Policy[Deterministic mandate and checkout policy]
  Express --> Sources[Channel3 / curated source adapters]
  Express --> LLM[Optional extraction and explanation provider]
  Policy --> Audit[Hash chained audit events]
```

New accounts get a personal workspace and an `OWNER` membership. Credentials are hashed with Node's scrypt implementation; opaque session and CSRF tokens are random, with only their SHA-256 hashes stored. Authenticated API access uses `mg_session` and a double-submit `mg_csrf` cookie/header. The database helpers read the current user from request context and scope mandate, proposal, evaluation, captured-item, and audit reads. Agent run IDs are scoped to the user who started the run.

AI output continues to feed the deterministic policy engine. An LLM response cannot alter the authenticated owner or directly authorize a purchase. Existing PayPal Sandbox and external checkout handoff behavior is preserved.

## Purchase review sequence

```mermaid
sequenceDiagram
  actor Buyer
  participant UI as Web app
  participant API as Express API
  participant Policy as Deterministic policy
  participant Store as SQLite
  Buyer->>UI: Submit shopping request / listing
  UI->>API: Authenticated request + CSRF proof
  API->>Store: Load only this user's mandate
  API->>Policy: Evaluate offer against mandate
  Policy-->>API: PASS / FAIL / REVIEW with reasons
  API->>Store: Record evaluation and owner-scoped audit event
  API-->>UI: Reviewable result
  Buyer->>UI: Explicitly approve sandbox checkout
  UI->>API: Authenticated approval request
  API->>Policy: Revalidate proposal and checkout evidence
  API-->>UI: Sandbox checkout or clearly labeled merchant handoff
```

## Storage and deployment status

SQLite remains the live application store. Schema setup in `server/src/db.js` adds user, workspace, membership, session, rate-limit, and ownership columns while retaining existing rows. Historical rows still owned by `local-user` are not assigned to a new account because the application cannot establish who owns them.

An initial PostgreSQL schema and an advisory-lock migration runner now live in `server/migrations/` and `server/src/migratePostgres.js`. Apply them separately with `npm run migrate:pg` and a `DATABASE_URL`; applied SQL checksums are recorded in `schema_migrations`, and changed applied migrations stop with an error. The `.down.sql` file is a manual destructive rollback and is not run automatically. This migration runner is not wired into application startup.

For legacy preservation, `npm run export:legacy-sqlite -- <source.db> <backup.db> <export.json>` first creates a SQLite backup and exports a checksummed record snapshot without modifying the source. `DATABASE_URL=... npm run import:legacy-archive -- <export.json>` stores those records in PostgreSQL's isolated `legacy_archive`, with `owner_status='unmapped'`, verifies per-record checksums and table counts, and can be rerun safely. This archive import is not a migration of active application records and does not grant users access.

The requested Neon PostgreSQL deployment still needs a deliberate application database-layer migration. Current data access is synchronous `better-sqlite3`; replacing it requires an async repository boundary across auth, routes, profiles, audit and agent code, transaction changes in payment capture, runtime pool/health/shutdown wiring, and integration tests against PostgreSQL. No PostgreSQL test server or `DATABASE_URL` is configured here. As a result, this build must stay local and must not be described as production deployable. `DATABASE_URL` and `PGSSLMODE` in `.env.example` are currently consumed only by the migration and archive tools.

Product discovery is limited to configured Channel3 and the existing curated/demo catalogue. Demo listings are only included when explicitly enabled. Checkout is PayPal Sandbox or a user-controlled merchant handoff; MandateGuard does not claim that an external order was completed.
