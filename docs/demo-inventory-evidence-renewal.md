# Controlled demo inventory evidence renewal

Refinement batch 2 changes the canonical `inventory()` records in
`server/src/catalogue/demo-inventory.json`. Their inventory hash is included in
the controlled website and seller registry evidence, and a per-listing binding
also includes that hash. The product identities, variants, prices, host,
operator, provider and seller IDs remain the same. The evidence hash and
per-listing trust evidence do change.

The new release therefore must not reuse the old enrollment as if it covered
the revised specifications. Before enabling protected demonstration purchasing
on a rollout, an authorized registry operator must renew both records. Old
proposals and approvals that contain the previous inventory fingerprint or
evidence IDs will fail revalidation; users must rerun evaluation and review a
new proposal. Renewal does not rewrite or migrate prior proposals.

## Authorized rollout procedure

Run this only after the new release is deployed to the intended environment,
with the release's `APP_BASE_URL` set to the production origin
`https://mandateguard-demo-f3i9.onrender.com`. Do not source or print a private
environment file. Use the separate registry writer connection only during the
approved registry maintenance step; the application runtime credential is not
the registry writer.

1. Confirm the deployed source version and calculate the exact inventory
   evidence hash from the deployed code and production URL configuration:

   ```powershell
   node --input-type=module -e "import {createHash} from 'node:crypto'; import {inventory} from './server/src/catalogue/demo.js'; console.log(createHash('sha256').update(JSON.stringify(inventory())).digest('hex'))"
   ```

   Record the 64-character output as `NEW_INVENTORY_HASH`. This uses the same
   `JSON.stringify(inventory())` formula as `scripts/local-demo-registry.js`.
2. With the authorized registry writer, inspect both current heads and
   eligible bindings. Resolve versions from this output; do not assume they
   are `1`:

   ```powershell
   node scripts/registry-admin.js status website demo-site
   node scripts/registry-admin.js status seller demo-store
   ```

3. Prepare fresh, reviewed evidence files outside the source tree. Use the
   exact current production host, operator and identity below, the same new
   hash for both records, and fresh UTC `observed_at`, `verified_at`,
   `review_at`, and `expires_at` values. The review and expiry deadlines must
   follow the platform's registry policy. These templates are not ready-to-run
   evidence until those timestamps and the current head versions are filled in.

   `website-renewal.json`:

   ```json
   {
     "scope": "demo",
     "host": "mandateguard-demo-f3i9.onrender.com",
     "operator_id": "demo:store",
     "listing_type": "direct_retailer",
     "verification_source": "MandateGuard controlled local inventory",
     "source_class": "owner_registry",
     "evidence_ref": "server/src/catalogue/demo-inventory.json",
     "evidence_hash": "NEW_INVENTORY_HASH",
     "observed_at": "FRESH_UTC_TIMESTAMP",
     "verified_at": "FRESH_UTC_TIMESTAMP",
     "review_at": "POLICY_APPROVED_UTC_DEADLINE",
     "expires_at": "POLICY_APPROVED_UTC_DEADLINE"
   }
   ```

   `seller-renewal.json` contains the same scope, source, hash and timestamps,
   plus:

   ```json
   {
     "provider": "mg_demo",
     "provider_seller_id": "controlled-store",
     "seller_id": "demo:store",
     "website_key": "demo-site",
     "website_version": "NEW_WEBSITE_VERSION"
   }
   ```

4. Renew the website at its inspected head version. Use the returned new
   website version in `seller-renewal.json`, then renew the seller at its
   separately inspected head version:

   ```powershell
   node scripts/registry-admin.js renew website demo-site WEBSITE_HEAD_VERSION .\website-renewal.json
   node scripts/registry-admin.js renew seller demo-store SELLER_HEAD_VERSION .\seller-renewal.json
   ```

   Registry conflicts are a stop condition. Re-read both heads and prepare
   evidence against the new versions; do not force a renewal.
5. Re-read both records and confirm the seller binds the new website version,
   their `evidence_hash` values equal `NEW_INVENTORY_HASH`, their identities
   match the exact controlled store above, and the runtime reports all five
   products as verified. Then have users rerun mandate evaluation. Do not
   restore or replay approvals from before the inventory change.

No production database operation is part of this implementation. This
procedure is for a separately authorized rollout only.
