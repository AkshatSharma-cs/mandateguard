import { createHash } from 'node:crypto';
import { createDatabase, createPool } from '../server/src/db.js';
import { inventory } from '../server/src/catalogue/demo.js';
import { resolveOffer } from '../server/src/policy/registry.js';
import { platformRegistry } from './registry-admin.js';

const url = new URL(process.env.REGISTRY_DATABASE_URL);
if (url.host !== '127.0.0.1:55439' || url.pathname !== '/mandateguard_demo_local') {
  throw Error('Unexpected registry database target');
}
const database = createDatabase(createPool({ connectionString: url.href }));
try {
  const registry = platformRegistry(database);
  const items = inventory();
  const now = Date.now();
  const proof = {
    scope: 'demo', verification_source: 'MandateGuard controlled local inventory',
    source_class: 'owner_registry', evidence_ref: 'server/src/catalogue/demo-inventory.json',
    evidence_hash: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
    observed_at: new Date(now).toISOString(), verified_at: new Date(now).toISOString(),
    review_at: new Date(now + 6 * 86400000).toISOString(), expires_at: new Date(now + 6 * 86400000).toISOString(),
  };
  // Reuse current records. The operator must explicitly handle revoked records.
  async function enroll(kind, key, record) {
    const prior = await registry.read(kind, key);
    if (!prior) return registry.create(kind, key, record);
    if (prior.status !== 'verified') throw Error('Controlled inventory registry record requires review');
    if (Date.parse(prior.review_at) > now && prior.evidence_hash === proof.evidence_hash &&
      (kind !== 'seller' || prior.website_version === record.website_version)) return prior;
    return registry.renew(kind, key, prior.version, record);
  }
  const first = items[0];
  const site = await enroll('website', 'demo-site', { ...proof, host: first.domain,
    operator_id: first.merchant_id, listing_type: 'direct_retailer' });
  await enroll('seller', 'demo-store', { ...proof, provider: first.provider,
    provider_seller_id: first.provider_seller_id, seller_id: first.merchant_id,
    website_key: 'demo-site', website_version: site.version });
  for (const item of items) if (!(await resolveOffer(item, database))) throw Error('Controlled listing failed registry verification');
  console.log('Verified controlled inventory listings:', items.length);
} finally {
  await database.close();
}
