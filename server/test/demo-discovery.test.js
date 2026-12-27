
import test from 'node:test';
import assert from 'node:assert/strict';
process.env.INCLUDE_DEMO_LISTINGS = 'true';
process.env.APP_BASE_URL = 'https://mandateguard.example.org';
const { demoDiscovery } = await import('../src/routes/discovery.js');
const { inventory } = await import('../src/catalogue/demo.js');
const { checkoutBoundary } = await import('../src/payments/checkoutBoundary.js');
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
test('missing demo specifications and reviews remain unconfirmed', () => {
  assert.equal(search('Bluetooth mouse').matches.length, 0);
  assert.equal(search('Bluetooth mouse').needs_evidence.length, 1);
  assert.equal(search('highest rated mouse').matches[0].rating, null);
});
test('hosted controlled listings retain the gateway boundary', () => {
  assert.equal(checkoutBoundary(inventory()[0]).checkout_mode, 'gateway');
  assert.equal(checkoutBoundary({ source: 'shopify', domain: 'retailer.example.org' }).checkout_mode, 'handoff');
});
test('invalid demo search fails validation', () => {
  assert.equal(search('').status, 400);
  assert.equal(search('mouse under $20 or keyboard').status, 400);
});
