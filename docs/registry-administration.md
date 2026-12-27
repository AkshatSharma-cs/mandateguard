# Platform registry and controlled demonstration

## Provision once

Use a dedicated PostgreSQL database and a private schema. An administrator creates three
independent logins. Use a different named writer per reviewer, with no membership in the other
roles. Keep authentication secrets in the deployment secret store. The commands below show
one reviewer. Run them only as part of an authorized installation.

```sql
CREATE ROLE mg_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
CREATE ROLE mg_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
CREATE ROLE mg_reviewer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
CREATE SCHEMA mg AUTHORIZATION mg_owner;
ALTER ROLE mg_owner SET search_path = mg;
ALTER ROLE mg_app SET search_path = mg;
ALTER ROLE mg_reviewer SET search_path = mg;
```

Use separate processes with a trusted search path, verified TLS and no untrusted schema creation.
Provide connection details through process secrets. The migration process alone receives the
owner's DATABASE_URL. Run from the repository root, with psql connection settings for the same owner and database.

```powershell
npm.cmd run migrate:pg
psql -X -v ON_ERROR_STOP=1 -v schema=mg -v runtime=mg_app -v writer=mg_reviewer -f scripts/registry-grants.sql
```

Apply the grants once to fresh roles. The audit policies separate reviewer system events from
application events. Only the owner should run full system-chain verification. Runtime tenant
isolation continues to use authenticated owner-scoped repositories. The reviewer can insert
immutable registry versions and corresponding audit rows. Restrict the login to platform staff.
Inspect existing inherited privileges before using any pre-existing roles.

The server receives only the application DATABASE_URL, MIGRATE_ON_START=false and a private
APPROVAL_HMAC_SECRET of at least 32 random characters. Production requires pre-applied migrations.
Use the separate CLI with REGISTRY_DATABASE_URL for the named reviewer. Run it from an isolated
administrative environment with no application secrets or tenant request context. The CLI shares
configuration validation. Use NODE_ENV=development and PGSSLMODE=verify-full in that separate
shell to avoid requiring application secrets. Only use disable for an isolated loopback database.

## Manual verification

Check domain control independently (for example, an operator-published challenge). Confirm
seller identity and the provider's exact seller identifier through an independent merchant
record. Record both proofs separately. A display name, domain allowlist, rating or search
result supplies no verification. Keep the source artifact privately and hash its exact bytes
with SHA-256. Use a non-secret reference. Use UTC ISO timestamps with milliseconds and Z.

Each evidence JSON file supplies verification_source, source_class (owner_registry or
independent_registry), evidence_ref, evidence_hash (64 lowercase hex characters), observed_at,
verified_at, review_at and expires_at. Review must occur by expiry. Website verification lasts
at most 30 days and seller verification at most 7 days. Use the following additional fields
for a controlled demonstration after inspecting the local inventory and the store operator.
Use separate website and seller files outside the checkout.

```json
{"scope":"demo","host":"demo.localhost","operator_id":"demo:store","listing_type":"direct_retailer"}
```

```json
{"scope":"demo","provider":"mg_demo","provider_seller_id":"controlled-store","seller_id":"demo:store","website_key":"demo-site","website_version":1}
```

```powershell
node scripts/registry-admin.js create website demo-site 0 $siteProof
node scripts/registry-admin.js create seller demo-store 0 $sellerProof
node scripts/registry-admin.js status website demo-site
node scripts/registry-admin.js history seller demo-store
```

Status includes the latest record and currently eligible bindings. A verified historical
record alone cannot establish eligibility. For a real merchant use scope external and
the exact provider namespace. The protected external adapter requires an explicit seller,
listing, variant, URL, price and observation time. Shopify shopping stays discovery-only.
A protected external result permits retailer handoff only, including when the legacy API
returns the sandbox_simulation label.

The number before the file is the expected head version. Inspect the head again after
any conflict. Supply fresh evidence for each change. Renewal keeps identity fixed.
The seller renewal file must bind the new website_version. Revocation requires a reason
in verification_source and a new evidence reference, hash and source class. Supersession
after revocation requires an observation later than the recorded revocation.

```powershell
node scripts/registry-admin.js renew website demo-site 1 $newSiteProof
node scripts/registry-admin.js renew seller demo-store 1 $sellerBoundToSiteVersion2
node scripts/registry-admin.js revoke seller demo-store 2 $revocationProof
node scripts/registry-admin.js supersede seller demo-store 3 $laterProofBoundToSiteVersion2
```

## Recruiter walkthrough

Use a local instance with INCLUDE_DEMO_LISTINGS=true, LLM_MODE=replay, no Channel3 key,
no payment credentials and the default demo domains. Start with node server/src/index.js.
Use normal registration, sign-in and CSRF. Confirm a USD profile with no add-ons or bundles
and a $20 cap. Set the allowed domain to demo.localhost. In Mandates request a wireless mouse under $20. Select the labelled Demo
wireless mouse ($14.99, graphite) and explicitly approve the proposal. Repeat with a $10
limit for a rejection. The local inventory also contains a keyboard, headset, monitor and
webcam. A fresh observation requires a new inventory read. Proposals expire against their
original 15-minute listing and price evidence. No Sandbox order or capture is enabled.
For an automated equivalent run the registered registry-runtime integration test via
npm.cmd run test:integration in an isolated test database.

## Privilege probe

For mandateguard_test_005b on 127.0.0.1 port 55439 only, provision two temporary logins
named mg_runtime_ and mg_writer_ with distinct 32-character lowercase hexadecimal suffixes.
Give them no memberships or ownership. Set TEST_runtime_USER, TEST_runtime_PASSWORD,
TEST_writer_USER and TEST_writer_PASSWORD in the process, plus the owner TEST_DATABASE_URL,
NODE_ENV=test and PGSSLMODE=disable for this loopback instance. Run
node scripts/run-postgres-tests.js --registry-roles. The runner drops its generated schema.
Drop only the two temporary logins after checking cleanup. No credentials belong in Git.
