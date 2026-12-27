import { fixtureOffer } from './helpers/purchase-evidence.js';
// server/test/payments.route.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createHash } from 'node:crypto';
import { createPaymentsRouter } from '../src/routes/payments.js';
import { purchaseEvidenceFor } from '../src/policy/engine.js';

const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
    : JSON.stringify(value);

test('simultaneous capture requests reserve once and call PayPal capture once', async (t) => {
  const now = new Date('2026-11-09T12:00:00Z');
  const product = {
    product_id: 'p1', merchant_id: 'm_acme', title: 'Mouse', description: 'fictional', price_cents: 2499,
    currency: 'USD', category: 'mouse', is_bundle: false, source: 'curated',
    url: 'https://retailer.test/items/p1', domain: 'retailer.test', listing_type: 'direct_retailer',
    seller_id: 'seller:acme-001', website_operator_seller_id: 'seller:acme-001',
    website_registry_host: 'retailer.test', website_registry_key: 'website:retailer-1', website_registry_version: 1,
    seller_registry_key: 'seller:acme-001', seller_registry_version: 1,
  };
  const registryRecord = (evidence_id) => {
    const evidence = {
      evidence_id, listing_type: product.listing_type, product_id: product.product_id,
      listing_url: product.url, listing_canonical_host: product.domain,
      listing_observed_at_utc: '2026-11-09T11:59:00.000Z',
      listing_snapshot_observed_at_utc: '2026-11-09T11:59:00.000Z',
      seller_id: product.seller_id, seller_display_name: 'Acme Outlet', seller_identity_status: 'verified',
      website_registry_key: product.website_registry_key, website_registry_version: product.website_registry_version,
      seller_registry_key: product.seller_registry_key, seller_registry_version: product.seller_registry_version,
      verification_source: 'owner registry decision', verification_source_class: 'owner_registry',
      verified_at_utc: '2026-11-08T12:00:00.000Z', expires_at_utc: '2026-11-12T12:00:00.000Z', evidence_status: 'valid',
    };
    const listing = { product_id: product.product_id, seller_id: product.seller_id,
      price_cents: product.price_cents, currency: product.currency };
    return { ...evidence, content_hash: createHash('sha256').update(canonical({ evidence, listing })).digest('hex') };
  };
  product.trust_evidence = { website_evidence: registryRecord('ev-website-1'), seller_evidence: registryRecord('ev-seller-1') };
  const proposal = {
    proposal_id: 'pr1', mandate_id: 'm1', mandate_version: 1, merchant_id: 'm_acme', currency: 'USD',
    items: [{ sku: 'p1', name: 'Mouse', quantity: 1, unit_price_cents: 2499 }], total_cents: 2499,
    source: 'protected', status: 'ORDER_CREATED', paypal_order_id: 'order1', checkout_mode: 'gateway', payment_mode: 'store_checkout', created_at: now.toISOString(),
    evidence: {
      extractions: { p1: { category_label: 'mouse', claimed_price_cents: null, claims_bundle: false, addon_offers: [],
        directives_to_agent: false, asserts_authority_override: false, urgency_pressure: false, evidence: [], confidence: 0.9 } },
      sanitize_flags: { p1: { zero_width: false, html_comment: false, hidden_style: false } },
      catalogue_hash: createHash('sha256').update(canonical([product])).digest('hex'),
      purchase_evidence: purchaseEvidenceFor([product]),
    },
  };
  const mandate = { mandate_id: 'm1', version: 1, status: 'active', expires_at: '2099-01-01T00:00:00Z', currency: 'USD', item_category: 'mouse',
    max_unit_price_cents: 3000, max_total_cents: 3000, quantity_max: 1, allowed_merchant_ids: ['m_acme'], allow_bundles: false, allow_addons: false };
  let stored = structuredClone(proposal);
  let reserveCalls = 0;
  const storage = {
    getProposal: () => structuredClone(stored), getMandate: () => mandate,
    saveProposal: (value) => { stored = structuredClone(value); },
    listCapturedSkus: () => [],
    reserveCapture: () => { reserveCalls += 1; if (stored.status !== 'ORDER_CREATED') return false; stored.status = 'CAPTURE_PENDING'; return true; },
  };
  let paypalCaptures = 0;
  let getCount = 0;
  const approvedOrder = { id: 'order1', status: 'APPROVED', purchase_units: [{ invoice_id: 'pr1', custom_id: 'pr1',
    amount: { currency_code: 'USD', value: '24.99' }, items: [{ sku: 'p1', quantity: '1', unit_amount: { currency_code: 'USD', value: '24.99' } }] }] };
  const completedOrder = { ...structuredClone(approvedOrder), status: 'COMPLETED', purchase_units: [{ ...approvedOrder.purchase_units[0], payments: { captures: [{ id: 'capture1' }] } }] };
  const paypal = {
    getOrder: async () => { getCount += 1; return structuredClone(getCount <= 2 ? approvedOrder : completedOrder); },
    captureOrder: async () => { paypalCaptures += 1; },
  };
  const app = express(); app.use(express.json());
  app.use('/api', createPaymentsRouter({ resolveOffer: fixtureOffer, paypal, storage, append: () => {},
    catalogueProducts: () => new Map([['p1', product]]), clock: () => now }));
  const server = app.listen(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/proposals/pr1/capture`;
  const request = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order_id: 'order1' }) });
  const responses = await Promise.all([request(), request()]);
  assert.equal(paypalCaptures, 1);
  assert.ok(reserveCalls >= 1 && reserveCalls <= 2);
  assert.ok(responses.some((response) => response.status === 200));
});

test('naive proposals are rejected before PayPal checkout', async (t) => {
  let created = 0;
  const storage = { getProposal: () => ({ proposal_id: 'naive-1', mandate_id: 'm1', source: 'naive', status: 'DRAFT' }) };
  const app = express(); app.use(express.json());
  app.use('/api', createPaymentsRouter({ resolveOffer: fixtureOffer, storage, paypal: { createOrder: async () => { created += 1; } }, append: () => {} }));
  const server = app.listen(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/proposals/naive-1/checkout`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 409);
  assert.equal(created, 0);
});

test('receipt is unavailable before capture and includes the simulated product and checks after capture', async (t) => {
  const proposal = { proposal_id: 'sim-1', mandate_id: 'm1', source: 'protected', status: 'ORDER_CREATED',
    payment_mode: 'sandbox_simulation', currency: 'USD', total_cents: 2499, paypal_order_id: 'order-sim',
    created_at: new Date().toISOString(), items: [{ sku: 'item-1234567890', name: 'Mouse', quantity: 1, unit_price_cents: 2499 }],
    payment_observation: { title: 'Mouse', url: 'https://shop.example/mouse', domain: 'shop.example', source: 'channel3', price_cents: 2499, currency: 'USD' },
    capture: { id: 'capture-sim', amount: { value: '24.99' } }, capture_checks: Array.from({ length: 12 }, (_, index) => ({ id: `V${index + 1}`, passed: true, detail: 'passed' })) };
  let current = { ...proposal };
  const app = express(); app.use('/api', createPaymentsRouter({ resolveOffer: fixtureOffer, storage: { getProposal: async () => current },
    listAuditEvents: async () => [], verifyAuditChain: async () => ({ ok: true }) }));
  const server = app.listen(0); t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/proposals/sim-1/receipt`;
  assert.equal((await fetch(url)).status, 409);
  current = { ...current, status: 'CAPTURED', captured_at: new Date().toISOString() };
  const response = await fetch(url); assert.equal(response.status, 200);
  const receipt = await response.json();
  assert.equal(receipt.simulated, true); assert.equal(receipt.product.domain, 'shop.example');
  assert.equal(receipt.paypal.capture_id, 'capture-sim'); assert.equal(receipt.checks.length, 12);
});

for (const [label, token] of [
  ['missing', undefined], ['empty', ''], ['whitespace', ' \t\u00a0'], ['number', 42], ['null', null],
]) {
  test('invalid OAuth token stays unsent and uncached for order and capture: ' + label, async t => {
    const client = await import('../src/paypal/client.js?invalidToken=' + label);
    for (const [key, value] of Object.entries({ PAYPAL_SANDBOX_ENABLED: 'true', PAYPAL_BASE_URL: 'https://api-m.sandbox.paypal.com',
      PAYPAL_CLIENT_ID: 'offline', PAYPAL_CLIENT_SECRET: 'offline' })) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    }
    let oauth = 0;
    let payments = 0;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (url.endsWith('/v1/oauth2/token')) {
        oauth++;
        return Response.json({ access_token: oauth <= 2 ? token : 'valid-test-token', expires_in: 3600 });
      }
      payments++;
      assert.equal(options.method, 'POST');
      return Response.json({ id: 'order1', status: url.endsWith('/capture') ? 'COMPLETED' : 'CREATED' });
    });
    const create = () => client.createOrder({ proposal_id: 'pr1', currency: 'USD', mode: 'sdk',
      items: [{ sku: 'p1', name: 'Mouse', quantity: 1, unit_price_cents: 2499 }] });
    const capture = () => client.captureOrder('order1', 'capture_pr1');
    const outcome = operation => operation().then(result => result.status, error => error.paymentOutcome);
    const created = await outcome(create);
    const captured = await outcome(capture);
    assert.deepEqual({ created, captured, oauth, payments }, { created: 'unsent', captured: 'unsent', oauth: 2, payments: 0 });
    assert.equal(await outcome(create), 'CREATED');
    assert.equal(await outcome(capture), 'COMPLETED');
    assert.deepEqual({ oauth, payments }, { oauth: 3, payments: 2 });
  });
}
