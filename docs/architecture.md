# MandateGuard architecture and database operations

## Runtime request path

```mermaid
flowchart LR
  Browser[React web app] -->|Session + CSRF| Express[Express API]
  Express --> Auth[Async session and workspace checks]
  Auth --> Scope[Async request identity]
  Scope --> Pool[PostgreSQL connection pool]
  Express --> Policy[Deterministic policy]
  Express --> Sources[Channel3 / curated source adapters]
  Express --> LLM[Optional extraction and explanation provider]
  Policy --> Audit[PostgreSQL hash-chained audit events]
```

PostgreSQL is the only runtime database. `server/src/db.js` owns the `pg` pool, async repository operations and pooled-client transactions. Runtime migrations are applied before the HTTP listener starts. The health endpoint checks PostgreSQL with `SELECT 1`; SIGTERM and SIGINT close the listener and pool.

New accounts receive a personal workspace and `OWNER` membership. Passwords use scrypt; opaque session and CSRF tokens are random and only their SHA-256 hashes are persisted. Authenticated requests retain `mg_session`, double-submit `mg_csrf`, and AsyncLocalStorage owner scoping. Mandates, proposals, evaluations, sessions, and profile reads/writes are owner-filtered; ownership is also enforced by PostgreSQL foreign keys and non-null owner columns. Agent run IDs remain process-local and owner-scoped.

## Transactions and concurrency

- Registration inserts the user, personal workspace, owner membership, and first session on one checked-out client. Unique email conflicts become the existing `EMAIL_UNAVAILABLE` response.
- Profile default changes acquire a per-owner transaction advisory lock and update each profile within the same transaction.
- Audit appends use a transaction advisory lock, reserve an identity value, read the previous hash and insert the next event on one client. Reads verify the global hash chain and filter returned events by owner.
- Rate-limit windows use one PostgreSQL `INSERT ... ON CONFLICT ... RETURNING` statement.
- Capture reservation is a conditional update of an `ORDER_CREATED` proposal and updates both its status column and JSON representation atomically. The external PayPal request is performed outside database locks, with the existing stable PayPal idempotency key used for retry handling.
- Individual mandate, proposal, and evaluation writes use atomic upserts. Owner-conflicting duplicate IDs are rejected. They do not keep locks open across LLM, catalogue or payment network calls.

## Migrations and local setup

The versioned SQL lives in `server/migrations/`. `server/src/migratePostgres.js` obtains a PostgreSQL advisory lock, stores SHA-256 checksums in `schema_migrations`, and executes each unapplied migration in its own transaction. Changed applied migrations stop startup. Down migrations are manual rollback scripts and are never run automatically. Migration `0003_runtime_ownership.sql` fails safely if active mandate/proposal/evaluation rows have no owner; it does not attach historical records to an arbitrary user.

Create an empty PostgreSQL database, configure `.env` from `.env.example`, and run:

```powershell
npm install
npm run migrate:pg
npm run build:web
npm start
```

Set `DATABASE_URL`, `PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS`, and `PG_CONNECTION_TIMEOUT_MS`. Local PostgreSQL may use `PGSSLMODE=disable`; production requires `PGSSLMODE=verify-full`. The production guard refuses to start without `DATABASE_URL`. There is no SQLite fallback. Never commit `.env` or connection credentials.

## Legacy SQLite archive

SQLite remains only in the development-only `better-sqlite3` dependency used by `npm run export:legacy-sqlite -- <source.db> <backup.db> <export.json>`. Export creates a separate SQLite backup and checksummed snapshot; it opens the source read-only and never overwrites it. `npm run import:legacy-archive -- <export.json>` stores records only in the isolated `legacy_archive` table, inside PostgreSQL transactions, with `owner_status='unmapped'`. These records are not active application records and are not readable through customer APIs. Import is explicit and never runs during application startup. Review importer checks and summaries before relying on archive transfer.

## Validation status and known limits

The migration must be exercised against PostgreSQL before being considered complete. This workspace did not have `psql`, `pg_isready`, Docker, or a configured test database at initial inspection. The pre-change suite passed against SQLite, which is not evidence of PostgreSQL behavior. Tests that instantiated SQLite must be replaced with PostgreSQL integration tests; report those as unverified until they run against a real PostgreSQL service. No cloud database or deployment is created by this project.

Product discovery uses configured Channel3 and the curated/demo catalogue. Demo listings require explicit enablement. Checkout remains PayPal Sandbox or a user-controlled merchant handoff; MandateGuard does not claim an external purchase completed.

## Purchase authorization integrity (Milestone 3)

- **Mandate versioning:** `updateMandateVersioned` (`server/src/db.js`) locks the mandate row, enforces optimistic concurrency via `expected_version`, increments `version` whenever a purchase-relevant field changes (`status`, limits, currency, merchants, domains, bundles, add-ons, first-party, category/query, expiry), and invalidates any `ACTIVE` approval state bound to an older version.
- **Immutable approval snapshots:** `purchase_approvals` stores a deterministically canonicalized purchase snapshot, its SHA-256 digest, and an HMAC-SHA256 signature keyed by `APPROVAL_HMAC_KEY_ID` (`server/src/approvals/snapshot.js`). A PostgreSQL `BEFORE UPDATE` trigger enforces snapshot immutability. Mutable lifecycle state (`ACTIVE`, `CONSUMING`, `CONSUMED`, `REVOKED`, `EXPIRED`, `INVALIDATED`) lives in `approval_states`.
- **Secret configuration and rotation:** Production startup requires `APPROVAL_HMAC_SECRET` (at least 32 characters). Never hardcode or expose the secret to clients. To rotate keys, deploy a new `APPROVAL_HMAC_KEY_ID` and `APPROVAL_HMAC_SECRET` while moving the previous `{ "<oldKeyId>": "<oldSecret>" }` mapping into `APPROVAL_HMAC_PREVIOUS_SECRETS` so existing unexpired approvals remain verifiable until they expire or are consumed. Missing/invalid signing configuration fails closed.
- **Single-use consumption & idempotent checkout:** `POST /api/proposals/:id/checkout` requires a valid `approval_id`, revalidates ownership, expiration, digest/HMAC, mandate activity and version, proposal version/merchant/product/price/currency/quantity, and deterministic policy decision, then atomically reserves `approval_states` (`ACTIVE` -> `CONSUMING`) and inserts into `checkout_idempotency` inside one transaction. External PayPal API calls run outside database locks. A partial unique index ensures at most one active or completed checkout per approval even across distinct idempotency keys.
- **Ambiguous failures:** Timeouts/5xx/network errors retain `CONSUMING` / `STARTED` state so retries reconcile instead of duplicating orders.
- **Per-chain tamper-evident audit trails:** New events use `chain_version = 2` with per-user partitions (`chain_id = 'user:<uuid>'`) and `system` (`chain_seq` starting at 1 per chain), serialized under a per-chain advisory lock. Legacy records (`chain_version = 1`) remain preserved and are verified independently. A database trigger blocks `UPDATE` and `DELETE` on `audit_events`. This makes tampering, deletions, gaps, and reordering detectable (**tamper-evident**, not tamper-proof against unrestricted database and signing-key access).
