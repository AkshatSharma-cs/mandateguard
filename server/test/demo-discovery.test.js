
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
process.env.INCLUDE_DEMO_LISTINGS = 'true';
process.env.APP_BASE_URL = 'https://mandateguard.example.org';
const { demoDiscovery } = await import('../src/routes/discovery.js');
const { inventory } = await import('../src/catalogue/demo.js');
const { hasSpecificationConflict } = await import('../src/catalogue/demo.js');
const { resolveOffer } = await import('../src/policy/registry.js');
const { checkoutBoundary } = await import('../src/payments/checkoutBoundary.js');
const { createDiscovery } = await import('../src/catalogue/discovery.js');
function search(query) {
  let result, status = 200;
  const response = { status(value) { status = value; return this; }, set() { return this; },
    json(value) { result = value; return this; } };
  demoDiscovery({ body: { query } }, response);
  return { status, ...result };
}
test('public demo shows exactly the controlled inventory without asserting registry verification', () => {
  const result = search('products');
  assert.equal(result.status, 200);
  assert.equal(result.provider.name, 'demo');
  assert.equal(result.matches.length, 5);
  assert.equal(result.checkout_eligible, false);
  for (const item of result.matches) {
    assert.equal(item.policy.controlled, true);
    assert.equal(item.seller.verified, false);
    assert.equal(item.rating, null);
    assert.equal(new URL(item.product_url).origin, process.env.APP_BASE_URL);
    assert.equal(item.variant_id, inventory().find(p => p.product_id === item.product_id).variant_id);
  }
});
test('demo search uses deterministic category and exact price boundaries', () => {
  assert.deepEqual(search('wireless mouse under $20').matches.map(p => p.product_id), ['demo-mouse']);
  assert.equal(search('mouse under $14.99').matches.length, 0);
  assert.equal(search('mouse up to $14.99').matches.length, 1);
  assert.equal(search('mouse under $10').matches.length, 0);
});
test('wireless evidence is projected from the trusted inventory and obeys strict budget limits', () => {
  const result = search('Wireless mouse under $20');
  assert.equal(result.matches.length, 1);
  assert.deepEqual(result.matches[0].specifications, inventory()[0].specifications);
  assert.equal(result.matches[0].specifications.connectivity, 'Bluetooth');
  assert.equal(result.matches[0].image_url, null);
  assert.equal(search('Wireless mouse under $10').matches.length, 0);
  assert.equal(search('highest rated mouse').matches[0].rating, null);
});
test('demo catalogue exposes controlled construction, switch and refresh evidence', () => {
  assert.deepEqual(inventory().map(item => item.trust_evidence_conflict), [false, false, false, false, false]);
  assert.equal(hasSpecificationConflict({ wireless: true, connectivity: 'USB-C' }), true);
  const keyboard = search('Mechanical keyboard red switches under $50').matches[0];
  const monitor = search('144Hz monitor under $100').matches[0];
  assert.equal(keyboard.product_id, 'demo-keyboard');
  assert.equal(keyboard.specifications.construction, 'Mechanical');
  assert.equal(keyboard.specifications.switch_type, 'Red linear');
  assert.equal(monitor.product_id, 'demo-monitor');
  assert.equal(monitor.specifications.refresh_rate, 144);
});
test('catalogue capabilities represent all four server configurations', () => {
  for (const [shopify, demo] of [[false, false], [false, true], [true, false], [true, true]]) {
    const discovery = createDiscovery({ settings: { SHOPIFY_DISCOVERY_ENABLED: shopify, INCLUDE_DEMO_LISTINGS: demo,
      CHANNEL3_API_KEY: '', CHANNEL3_REGION: 'US', APP_BASE_URL: 'https://example.org' }, catalogueProducts: () => [], merchants: () => [] });
    assert.deepEqual([discovery.getDiscoveryStatus().shopify_enabled, discovery.getDiscoveryStatus().demo_listings], [shopify, demo]);
  }
});
test('controlled registry bindings require the exact current whole-inventory evidence hash', async () => {
  const currentHash = createHash('sha256').update(JSON.stringify(inventory())).digest('hex');
  const registry = { seller_id: 'demo:store', listing_type: 'direct_retailer',
    website_registry_key: 'demo-site', website_registry_version: 2,
    seller_registry_key: 'demo-store', seller_registry_version: 2,
    website_registry_host: inventory()[0].domain, website_operator_seller_id: 'demo:store',
    operator_id: 'demo:store', website_verified_at: new Date(Date.now() - 1000), seller_verified_at: new Date(Date.now() - 1000),
    website_review_at: new Date(Date.now() + 86400000), seller_review_at: new Date(Date.now() + 86400000),
    website_source_class: 'owner_registry', seller_source_class: 'owner_registry',
    website_hash: currentHash, seller_hash: currentHash };
  const database = { query: async () => ({ rows: [registry] }) };
  assert.ok(await resolveOffer(inventory()[0], database));
  assert.equal(await resolveOffer(inventory()[0], { query: async () => ({ rows: [{ ...registry, seller_hash: '0'.repeat(64) }] }) }), null);
});
test('hosted controlled listings retain the gateway boundary', () => {
  assert.equal(checkoutBoundary(inventory()[0]).checkout_mode, 'gateway');
  assert.equal(checkoutBoundary({ source: 'shopify', domain: 'retailer.example.org' }).checkout_mode, 'handoff');
});
test('invalid demo search fails validation', () => {
  assert.equal(search('').status, 400);
  assert.equal(search('mouse under $20 or keyboard').status, 400);
});
