import { createHash } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { createSessionMiddleware, requireAuth, requireCsrf } from '../src/auth.js';
import { createDiscovery } from '../src/catalogue/discovery.js';
import { enrichShopify } from '../src/catalogue/enrichment.js';
import { assessDiscoveryOffer, discoveryConstraints } from '../src/catalogue/filter.js';
import { normalizeShopifyOffers } from '../src/catalogue/normalize.js';
import { createDiscoveryRouter } from '../src/routes/discovery.js';

const now = '2026-01-01T10:00:00.000Z';
const csrf = 'fixture-csrf';
const csrfHash = createHash('sha256').update(csrf).digest('hex');
const market = { country: 'US', currency: 'USD' };
const listUrl = 'https://retailer.example.com/products/item?_gsid=fixture&utm_source=shopify';
const checkoutUrl = 'https://retailer.example.com/buy/variant:1?_gsid=fixture';

test('Logitech exclusion removes established identities from both groups and retrieval', async t => {
  let retrieval;
  const post = await testRouter(t, { search: async text => {
    retrieval = text;
    return normalize(cluster('Logitech Wireless Mouse', {}, { brand: 'Logitech' }),
      cluster('Logitech Mouse', {}, { brand: null }), cluster('Wireless Mouse', {}, { brand: 'Acme' }));
  } });
  const body = await (await post({ query: 'Wireless mouse under $20 excluding Logitech' })).json();
  assert.deepEqual([...body.matches, ...body.needs_evidence].map(item => item.title), ['Wireless Mouse']);
  assert.equal(retrieval, 'Wireless mouse');
});

function cluster(title, variant = {}, product = {}) {
  const id = title.replace(/\W+/g, '-');
  return { id: 'product:' + id, title, brand: 'Example', ...product,
    variants: [{ id: 'variant:' + id, title, url: listUrl, checkout_url: checkoutUrl,
      availability: { available: true }, price: { amount: 1499, currency: 'USD' },
      seller: { id: 'seller:example', name: 'Example Store', verified: true },
      rating: { value: 4.8, count: 12 }, condition: ['new'],
      media: [{ type: 'image', url: 'https://cdn.example.com/image.png' }],
      fulfillment: { methods: [{ type: 'shipping', options: [{ title: 'Standard', total: { amount: 399, currency: 'USD' },
        earliest_fulfillment_time: '2026-01-03T00:00:00-05:00', private_provider_field: 'omit' }] }] },
      private_provider_field: 'omit',
      ...variant }],
  };
}

function normalize(...products) {
  return normalizeShopifyOffers(products, { limit: 10, maxPrice: null, allowedDomains: [], retrievedAt: now });
}

for (const entry of [
  ['Bluetooth qualifies as wireless', 'Wireless mouse under $20', cluster('Bluetooth Mouse'), 'MATCH'],
  ['structured exact-variant connection qualifies', 'Bluetooth mouse', cluster('Model Z', {
    title: 'Blue', specifications: { connectivity: 'Bluetooth' },
  }, { categories: [{ taxonomy: 'merchant', value: 'Electronics > Computer Mice' }] }), 'MATCH'],
  ['structured Bluetooth support implies wireless', 'Wireless mouse', cluster('Mouse Model Z', {
    specifications: { bluetooth: true },
  }), 'MATCH'],
  ['description mentioning accessories is irrelevant', 'Wireless mouse', cluster('Wireless Mouse with USB Receiver', {},
    { description: { plain: 'Mouse pad, replacement switch and other accessories sold separately' } }), 'MATCH'],
  ['wrong category', 'Wireless mouse', cluster('Wireless Keyboard'), 'REJECT', 'VARIANT_CATEGORY_MISMATCH'],
  ['variant category overrides parent', 'Mechanical keyboard', cluster('Mechanical Keyboard', { title: 'Gaming Mouse' }),
    'REJECT', 'VARIANT_CATEGORY_MISMATCH'],
  ['standalone receiver', 'Wireless mouse', cluster('Wireless USB Receiver for Logitech Mouse'), 'REJECT', 'VARIANT_ACCESSORY'],
  ['replacement feet', 'Mouse', cluster('Replacement Mouse Feet'), 'REJECT', 'VARIANT_ACCESSORY'],
  ['selected kit with mounting parts is an accessory', 'Mechanical keyboard', cluster('Board Model Extra Parts', {
    options: [{ name: 'Style', label: 'Foam Kit (PCB + Plate + Case)' }],
  }), 'REJECT', 'VARIANT_ACCESSORY'],
  ['mounting plate selection', 'Mechanical keyboard under $50', cluster('Mechanical Keyboard', {
    options: [{ name: 'Color', label: 'Lite専用pcbマウントプレート(Iso)' }, { name: 'Product', label: 'Lite Violet Switch' }],
  }), 'REJECT', 'VARIANT_ACCESSORY'],
  ['membrane with mechanical feel', 'Mechanical keyboard', cluster('Membrane Keyboard with Mechanical Feel'),
    'REJECT', 'KEYBOARD_TYPE_MISMATCH'],
  ['selected structured membrane contradicts title', 'Mechanical keyboard', cluster('Mechanical Keyboard',
    { specifications: { switch_type: 'membrane' } }), 'NEEDS_EVIDENCE', 'KEYBOARD_TYPE_CONFLICT'],
  ['unknown switch type', 'Mechanical keyboard', cluster('Keyboard K1', {}, { description: { plain: 'A mechanical keyboard' } }),
    'NEEDS_EVIDENCE', 'KEYBOARD_TYPE_UNKNOWN'],
  ['USB-C audio', 'USB-C headphones under $30', cluster('Wired Type-C Earbuds'), 'MATCH'],
  ['USB-C charging cannot establish audio', 'USB-C headphones', cluster('Bluetooth Headphones USB-C Charging'),
    'NEEDS_EVIDENCE', 'CONNECTIVITY_UNKNOWN'],
  ['USB-C charging only conflicts with audio', 'USB-C headphones', cluster('Wireless Headphones USB-C Charging Only'),
    'REJECT', 'CONNECTIVITY_MISMATCH'],
  ['wired selection supersedes wireless parent', 'Wireless mouse', cluster('Wireless Mouse', { title: 'Wired Mouse' }),
    'REJECT', 'CONNECTIVITY_MISMATCH'],
  ['wireless cannot establish Bluetooth', 'Bluetooth mouse', cluster('Wireless Mouse'), 'NEEDS_EVIDENCE', 'CONNECTIVITY_UNKNOWN'],
  ['inferred option alone cannot establish Bluetooth', 'Bluetooth mouse', cluster('Wireless Mouse',
    { options: [{ name: 'Connectivity', label: 'Bluetooth' }] }), 'NEEDS_EVIDENCE', 'CONNECTIVITY_UNKNOWN'],
  ['connectivity conflicts remain unresolved', 'Wireless mouse', cluster('Wired Mouse',
    { specifications: { connectivity: 'Bluetooth' } }), 'NEEDS_EVIDENCE', 'CONNECTIVITY_CONFLICT'],
  ['refurbished variant excluded', 'Mouse no refurbished', cluster('Mouse', { title: 'Refurbished Mouse' }),
    'REJECT', 'EXCLUDED_ATTRIBUTE'],
  ['inferred new condition cannot clear exclusion', 'Mouse no refurbished', cluster('Mouse'),
    'NEEDS_EVIDENCE', 'EXCLUSION_UNKNOWN'],
  ['explicit standalone bundle exclusion', 'Wireless mouse no bundles', cluster('Wireless Mouse Standalone'), 'MATCH'],
  ['bundle component requirement excluded', 'Wireless mouse no bundles', cluster('Wireless Mouse',
    { requires: { components: true } }), 'REJECT', 'EXCLUDED_ATTRIBUTE'],
  ['unconfirmed stock', 'Wireless mouse', cluster('Wireless Mouse', { availability: {} }), 'NEEDS_EVIDENCE', 'STOCK_UNKNOWN'],
  ['query and inferred description do not establish category', 'Wireless mouse', cluster('Model Z',
    {}, { description: { plain: 'A wireless mouse' } }), 'NEEDS_EVIDENCE', 'CATEGORY_UNKNOWN'],
]) {
  const [name, query, fixture, outcome, reason] = entry;
  test(name, () => {
    const [candidate] = normalize(fixture);
    const result = assessDiscoveryOffer(candidate, discoveryConstraints({ query, market, limit: 10 }));
    assert.equal(result.outcome, outcome);
    if (reason) assert.ok(result.reasons.some(value => value.code === reason), JSON.stringify(result));
  });
}

test('a mismatched purchase variant is rejected before interpreting product evidence', () => {
  const [candidate] = normalize(cluster('Wireless Mouse'));
  const result = assessDiscoveryOffer({ ...candidate, offer: { ...candidate.offer, variant_id: 'unrelated' } },
    discoveryConstraints({ query: 'Wireless mouse', market, limit: 10 }));
  assert.equal(result.reasons[0].code, 'VARIANT_IDENTITY_MISMATCH');
});

async function testRouter(t, overrides) {
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    req.cookies = req.get('cookie') === 'mg_session=fixture; mg_csrf=' + csrf ? { mg_session: 'fixture', mg_csrf: csrf } : {};
    next();
  });
  app.use(createSessionMiddleware({ resolve: raw => raw === 'fixture' ? { user_id: 'user-fixture', csrf_hash: csrfHash } : null }));
  app.use('/api', requireAuth, requireCsrf);
  app.use('/api/discovery', createDiscoveryRouter({ isEnabled: () => true,
    rateLimit: async () => ({ allowed: true }), ...overrides }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return (body, { auth = true, token = csrf, signal } = {}) => fetch(
    'http://127.0.0.1:' + server.address().port + '/api/discovery/search', {
      method: 'POST', signal, headers: { 'content-type': 'application/json',
        ...(auth ? { cookie: 'mg_session=fixture; mg_csrf=' + csrf } : {}), ...(token ? { 'x-csrf-token': token } : {}) },
      body: JSON.stringify(body),
    },
  );
}

test('authenticated, CSRF-protected search separates outcomes and projects only discovery evidence', async t => {
  let searches = 0;
  const candidates = normalize(cluster('Wireless Mouse'), cluster('Model AA'), cluster('USB Receiver'));
  const post = await testRouter(t, {
    rateLimit: async (key, { limit, windowMs }) => {
      assert.deepEqual([key, limit, windowMs], ['discovery:user-fixture', 10, 60_000]);
      return { allowed: true };
    },
    search: async (query, options) => {
      searches += 1;
      assert.equal(query, 'Wireless mouse');
      assert.equal(options.discovery_only, true);
      assert.equal(options.max_price_comparator, 'LT');
      assert.equal(options.max_price_cents, 2000);
      assert.equal(options.limit, 10);
      assert.ok(options.signal instanceof AbortSignal);
      return candidates;
    },
  });
  const query = { query: 'Wireless mouse under $20' };
  assert.equal((await post(query, { auth: false })).status, 401);
  assert.equal((await post(query, { token: null })).status, 403);
  assert.equal((await post(query, { token: 'wrong' })).status, 403);
  assert.equal(searches, 0);
  const response = await post(query);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.deepEqual(body.context, { query: query.query, market, category: 'mouse',
    item_price: { max_cents: 2000, comparator: 'LT' }, attributes: { connectivity: ['wireless'], keyboard_type: null }, exclude: [] });
  assert.deepEqual(body.counts, { candidates: 3, match: 1, needs_evidence: 1, reject: 1, shown: 2 });
  assert.deepEqual(body.rejections, { VARIANT_ACCESSORY: 1 });
  assert.equal(body.matches[0].product_url, listUrl);
  assert.equal(body.matches[0].rating.count, 12);
  assert.equal(body.matches[0].shipping_estimates[0].price_cents, 399);
  assert.equal(body.matches[0].shipping_estimates[0].earliest, '2026-01-03T00:00:00-05:00');
  assert.equal(body.matches[0].seller.verified, false);
  assert.equal(body.matches[0].checkout_eligible, false);
  assert.equal(body.matches[0].discovery_only, true);
  assert.equal(body.needs_evidence[0].outcome, 'NEEDS_EVIDENCE');
  assert.doesNotMatch(JSON.stringify(body), /checkout_url|private_provider_field|\/buy\/|proposal/);
  const limited = await (await post({ ...query, limit: 1, max_price_cents: 2000 })).json();
  assert.equal(limited.counts.shown, 1);
  assert.equal(limited.counts.needs_evidence, 1);
  assert.deepEqual(limited.needs_evidence, []);
  assert.ok(limited.warnings.some(warning => warning.code === 'DISPLAY_LIMIT'));
});

test('invalid request parameters and privilege overrides are rejected before quota or search', async t => {
  const untouched = () => assert.fail('Invalid requests must not reach quota or the provider');
  const post = await testRouter(t, { search: untouched, rateLimit: untouched });
  for (const fields of [
    { query: ' ' }, { market: { country: 'CA', currency: 'CAD' } }, { limit: 11 }, { category: 'unknown' },
    { max_price_cents: -1 }, { max_price_comparator: 'LT' }, { attributes: { connectivity: ['nfc'] } },
    { discovery_only: false }, { provider: 'channel3' }, { checkout_eligible: true }, { seller_verified: true },
    { attributes: { evidence_status: 'verified' } }, { query: 'Mouse under $20.123' },
    { query: 'Mouse item price under $20 including shipping' }, { query: 'Mouse under $20', max_price_cents: 2500 },
  ]) {
    const response = await post({ query: 'Mouse', ...fields });
    assert.equal(response.status, 400, JSON.stringify(fields));
    assert.equal((await response.json()).error.code, 'VALIDATION_ERROR');
  }
});

test('the D1 adapter enforces strict or inclusive item prices, USD and sale-ready stock for the endpoint', async t => {
  const calls = [];
  const product = cluster('Wireless Mouse', { price: { amount: 2000, currency: 'USD' } });
  product.variants.push(
    { ...product.variants[0], id: 'variant:foreign', price: { amount: 1500, currency: 'INR' } },
    { ...product.variants[0], id: 'variant:unavailable', availability: { available: false } },
    { ...product.variants[0], id: 'variant:over', price: { amount: 2001, currency: 'USD' } },
  );
  const discovery = createDiscovery({
    settings: { SHOPIFY_DISCOVERY_ENABLED: true, NODE_ENV: 'development' },
    fetchImpl: async (url, request) => {
      assert.equal(new URL(url).host, 'catalog.shopify.com');
      calls.push(JSON.parse(request.body).params.arguments.catalog);
      return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: {
        ucp: { status: 'success' }, products: [product],
      } } });
    },
  });
  const post = await testRouter(t, { search: discovery.searchProducts, settings: { CHANNEL3_DISCOVERY_RETAILERS: ['example.com'] } });
  const strict = await (await post({ query: 'Wireless mouse below $20' })).json();
  const inclusive = await (await post({ query: 'Wireless mouse up to $20' })).json();
  assert.equal(strict.counts.candidates, 0);
  assert.equal(inclusive.counts.candidates, 1);
  assert.equal(inclusive.matches[0].price_cents, 2000);
  assert.deepEqual(calls.map(call => call.filters.price.max), [1999, 2000]);
});

test('disabled provider, per-user rate limiting, and upstream errors are reported without fallback or internal details', async t => {
  let mode = 'disabled';
  let searches = 0;
  const post = await testRouter(t, {
    isEnabled: () => mode !== 'disabled',
    rateLimit: async () => mode === 'user-rate' ? { allowed: false, retry_after_ms: 2100 } : { allowed: true },
    search: async () => {
      searches += 1;
      throw Object.assign(new Error('Internal upstream diagnostic'), {
        code: mode === 'upstream-rate' ? 'SHOPIFY_RATE_LIMIT' : 'SHOPIFY_TIMEOUT',
        retryAt: Date.now() + 5000,
      });
    },
  });
  for (const [state, status, providerState] of [
    ['disabled', 503, 'disabled'], ['user-rate', 429, null],
    ['upstream-rate', 429, 'rate_limited'], ['timeout', 503, 'unavailable'],
  ]) {
    mode = state;
    const result = await post({ query: 'Mouse' });
    const response = await result.json();
    assert.equal(result.status, status);
    if (providerState) {
      assert.equal(response.provider.status, providerState);
      assert.deepEqual(response.matches, []);
    } else {
      assert.equal(result.headers.get('retry-after'), '3');
      assert.equal(response.error.code, 'RATE_LIMITED');
    }
    assert.doesNotMatch(JSON.stringify(response), /Internal upstream diagnostic|SHOPIFY_TIMEOUT/);
  }
  assert.equal(searches, 2);
});

test('disconnect cancels the discovery adapter call', { timeout: 5000 }, async t => {
  let started;
  let cancelled;
  const entered = new Promise(resolve => { started = resolve; });
  const aborted = new Promise(resolve => { cancelled = resolve; });
  const post = await testRouter(t, { search: (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      cancelled();
      reject(signal.reason);
    }, { once: true });
    started();
  }) });
  const client = new AbortController();
  const request = post({ query: 'Mouse' }, { signal: client.signal });
  await entered;
  client.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await aborted;
});

const cost = amount => ({ price: { amount, currency: 'USD' } });
const byBrand = brand => ({ brand });
const red = 'Mechanical keyboard under $60 with red switches';
const monitor = 'Monitor under $100 with at least 144Hz';
const except = 'Wireless mouse under $20 except Logitech and Razer';
const range = 'Mouse between $10 and $25';
const gaming = 'Gaming mouse preferably Logitech';
const rechargeable = 'Cheapest rechargeable Bluetooth mouse';

for (const [name, query, product, expected] of [
  ['second exclusion overrides missing connectivity', except, cluster('Mouse', {}, byBrand('RAZER')), 'REJECT'],
  ['missing brand', except, cluster('Wireless Mouse', {}, byBrand(null)), 'NEEDS_EVIDENCE'],
  ['title boundary', except, cluster('LogitechPlus Wireless Mouse', {}, byBrand('LogitechPlus')), 'MATCH'],
  ['compatibility is not manufacturer', except, cluster('Wireless Mouse compatible with Logitech', {}, byBrand('Acme')), 'MATCH'],
  ['multiple negative cues', 'Mouse without Logitech and not Razer', cluster('Mouse', {}, byBrand('Logitech')), 'REJECT'],
  ['arbitrary brand', 'Orbit Labs mouse', cluster('Mouse', {}, byBrand('Orbit Labs')), 'MATCH'],
  ['mandatory brand violation', 'Orbit Labs mouse', cluster('Mouse', {}, byBrand('Other')), 'REJECT'],
  ['trailing price', 'Mouse excluding Logitech under $20', cluster('Mouse', cost(2000)), 'REJECT'],
  ['switch option', red, cluster('Mechanical Keyboard', { options: [{ name: 'Switch', label: 'Cherry MX Red' }],
    specifications: { switch_type: 'red' } }), 'MATCH'],
  ['inferred switch option alone', red, cluster('Mechanical Keyboard', { options: [{ name: 'Switch', label: 'Cherry MX Red' }] }), 'NEEDS_EVIDENCE'],
  ['switch color differs', red, cluster('Mechanical Keyboard with blue switches'), 'REJECT'],
  ['case color', red, cluster('Red Mechanical Keyboard', { specifications: { color: 'red' } }), 'NEEDS_EVIDENCE'],
  ['switch conflict', red, cluster('Mechanical Keyboard red switches', { specifications: { switch_type: 'blue' } }), 'NEEDS_EVIDENCE'],
  ['refresh equality', monitor, cluster('Monitor', { specifications: { refresh_rate_hz: 144 } }), 'MATCH'],
  ['refresh too low', monitor, cluster('120Hz Monitor'), 'REJECT'],
  ['unrelated Hz', monitor, cluster('Monitor', { specifications: { power: '144Hz' } }), 'NEEDS_EVIDENCE'],
  ['refresh over budget', monitor, cluster('Monitor', cost(10000)), 'REJECT'],
  ['gaming preference', gaming, cluster('Gaming Mouse', {}, byBrand('Acme')), 'MATCH'],
  ['gaming unknown', gaming, cluster('Mouse', {}, byBrand('Logitech')), 'NEEDS_EVIDENCE'],
  ['rechargeable missing', rechargeable, cluster('Bluetooth Mouse'), 'NEEDS_EVIDENCE'],
  ['negative rechargeable', rechargeable, cluster('Non-rechargeable Bluetooth Mouse'), 'REJECT'],
  ['estimated shipping', 'Keyboard under $50 including shipping', cluster('Keyboard'), 'NEEDS_EVIDENCE'],
  ['total price violation', 'Keyboard under $50 total', cluster('Keyboard', cost(5000)), 'REJECT'],
  ['total unknown', 'Keyboard up to $50 total', cluster('Keyboard', cost(5000)), 'NEEDS_EVIDENCE'],
  ['strict stars', 'Headphones rated above 4 stars', cluster('Headphones', { rating: { value: 4 } }), 'REJECT'],
  ['inclusive stars', 'Headphones rated at least 4 stars', cluster('Headphones', { rating: { value: 4 } }), 'MATCH'],
  ['unknown stars', 'Headphones rated above 4 stars', cluster('Headphones', { rating: null }), 'NEEDS_EVIDENCE'],
  ['lower equality', range, cluster('Mouse', cost(1000)), 'MATCH'],
  ['upper equality', range, cluster('Mouse', cost(2500)), 'MATCH'],
  ['below range', range, cluster('Mouse', cost(999)), 'REJECT'],
  ['above range', range, cluster('Mouse', cost(2501)), 'REJECT'],
  ['dual-mode excluded', 'Wired mouse excluding wireless models', cluster('Wired and Wireless Mouse'), 'REJECT'],
  ['wired allowed', 'Wired mouse excluding wireless models', cluster('Wired Mouse'), 'MATCH'],
  ['soft connectivity', 'Mouse preferably Bluetooth', cluster('Wired Mouse'), 'MATCH'],
  ['mixed cues', 'Mouse preferably Logitech but not Razer', cluster('Mouse', {}, byBrand('Razer')), 'REJECT'],
  ['explicit manufacturer', 'Mouse brand Blue Orbit', cluster('Mouse', {}, byBrand('Blue Orbit')), 'MATCH'],
  ['short brand name', 'Mouse excluding brand A', cluster('Mouse', {}, byBrand('A')), 'REJECT'],
  ['variant brand', except, cluster('Wireless Mouse', { specifications: { brand: 'Logitech' } }, byBrand(null)), 'REJECT'],
  ['conflicting brand', 'Logitech mouse', cluster('Mouse', { specifications: { brand: 'Logitech' } }), 'NEEDS_EVIDENCE'],
  ['dashed range', 'Mouse $10-$25', cluster('Mouse', cost(999)), 'REJECT'],
  ['negative comparison', 'Mouse not more than $20', cluster('Mouse', cost(2000)), 'MATCH'],
  ['typed range', 'Monitor between 120 and 144Hz', cluster('144Hz Monitor'), 'MATCH'],
  ['strict frequency', 'Monitor above 144Hz', cluster('144Hz Monitor'), 'REJECT'],
  ['negated feature', 'Mouse non-rechargeable', cluster('Rechargeable Mouse'), 'REJECT'],
  ['title only', except, cluster('Logitech G Wireless Mouse', {}, byBrand(null)), 'REJECT'],
  ['known violation beats missing brand', except, cluster('Mouse', cost(2000), byBrand(null)), 'REJECT'],
]) {
  test('D4 ' + name, () => {
    const constraints = discoveryConstraints({ query, market, limit: 6 });
    assert.equal(assessDiscoveryOffer(normalize(product)[0], constraints).outcome, expected);
    for (const rule of [...constraints.intent.required, ...constraints.intent.preferred, ...constraints.intent.excluded]) {
      assert.ok(rule.sourceText && query.includes(rule.sourceText));
    }
  });
}

test('D4 clarify contradictory or unsupported requirements before quota', async t => {
  const post = await testRouter(t, { rateLimit: () => assert.fail('quota consumed') });
  for (const request of [
    { query: 'Mouse under $20 and above $30' }, { query: 'Mouse above $20 and up to $20' },
    { query: 'Mouse between $25 and $10' }, { query: 'Mouse under $20 or $30' },
    { query: 'Mouse with 1600 DPI' }, { query: 'Logitech mouse excluding Logitech' },
    { query: 'USB-C mouse' }, { query: 'Mouse excluding' }, { query: 'Monitor between 165 and 144Hz' },
    { query: '2.4GHz mouse' }, { query: 'Mouse excluding Logitech with Bluetooth' },
    { query: 'Monitor excluding between 120 and 144Hz' },
    { query: 'Mechanical keyboard', attributes: { keyboard_type: 'membrane' } },
    { query: 'Mouse excluding wireless', attributes: { connectivity: ['bluetooth'] } },
  ]) {
    const response = await post(request);
    assert.equal(response.status, 400, request.query);
    assert.ok((await response.json()).error.message);
  }
});

test('D4 preserves structured requirements alongside positive retrieval text', () => {
  const constraints = discoveryConstraints({ query: 'Monitor with at least 144Hz excluding Orbit',
    market, max_price_cents: 20000, max_price_comparator: 'LT', exclude: ['used'] });
  assert.equal(constraints.provider_query, 'Monitor with 144Hz');
  assert.deepEqual(constraints.intent.excluded.map(rule => rule.value), ['orbit', 'used']);
  assert.ok(constraints.intent.required.some(rule => rule.field === 'item_price' && rule.operator === 'LT' && rule.value === 20000));
});

test('D4 explicit sorts before limits with stable ties, constraints survive projection', async t => {
  let products = normalize(...[ ['B', 1200, 5], ['A', 1200, 4.7], ['C', 1800, 4] ].map(([model, amount, value]) =>
    cluster('Rechargeable Bluetooth Mouse ' + model, { ...cost(amount), rating: { value } })));
  const post = await testRouter(t, { search: async () => products });
  const search = async query => (await post({ query, limit: 1 })).json();
  const first = await search(rechargeable);
  assert.equal(first.matches[0].price_cents, 1200);
  products = products.reverse();
  assert.equal((await search(rechargeable)).matches[0].offer_id, first.matches[0].offer_id);
  assert.equal((await search('Highest-rated mouse')).matches[0].rating.value, 5);
  const result = await search('Mouse preferably Logitech excluding Razer');
  assert.equal(result.intent.preferred[0].value, 'logitech');
  assert.equal(result.intent.excluded[0].value, 'razer');
  assert.equal(result.matches[0].product_url, listUrl);
});

test('D4 shipping-inclusive budget accepts estimates only as unresolved', async t => {
  const post = await testRouter(t, { search: async () => normalize(cluster('Keyboard')) });
  const result = await (await post({ query: 'Keyboard under $50 including shipping' })).json();
  assert.equal(result.context.item_price, null);
  assert.equal(result.intent.required[0].field, 'item_plus_shipping');
  assert.equal(result.needs_evidence[0].reasons[0].field, 'item_plus_shipping');
  assert.equal(result.matches.length, 0);
});

const enrichment = { SHOPIFY_ENRICHMENT_ENABLED: true, SHOPIFY_DETAIL_LIMIT: 3,
  SHOPIFY_DETAIL_CONCURRENCY: 2, SHOPIFY_DETAIL_BUDGET_MS: 2000 };
const pendingMonitor = () => normalize(cluster('Monitor'));
const enrich = (rows, search, settings = {}, signal = new AbortController().signal) =>
  enrichShopify(rows, discoveryConstraints({ query: monitor }), search, signal, { ...enrichment, ...settings });

test('D5A resolves exact variant refresh rate without replacing search attribution or timestamps', async t => {
  const detail = cluster('Monitor', { url: listUrl + '&extra=detail', specifications: { refresh_rate_hz: 144 },
    observed_at: '2025-12-31T10:00:00Z' }, { manufacturer: 'Maker', model: 'ZX5' });
  const search = async (_, options) => {
    if (!options.variant_id) return pendingMonitor();
    assert.equal(options.discovery_only, true);
    assert.equal(options.variant_id, 'variant:Monitor');
    return normalize(detail);
  };
  const post = await testRouter(t, { settings: enrichment, search });
  const body = await (await post({ query: monitor })).json();
  assert.equal(body.enrichment.before_needs_evidence, 1);
  assert.equal(body.enrichment.specifications, 1);
  const [match] = body.matches;
  assert.equal(match.product_url, listUrl);
  assert.equal(match.model, 'ZX5');
  assert.equal(match.manufacturer, 'Maker');
  assert.equal(match.observed_at, null);
  assert.equal(match.checkout_eligible, false);
  assert.equal(match.seller.verified, false);
  const { candidates: [row] } = await enrich(pendingMonitor(), search);
  assert.equal(row.discovery_provenance.detail.fields['variant.refresh_rate_hz'].observed_at, '2025-12-31T10:00:00.000Z');
  assert.equal(row.discovery_provenance.price.observed_at, null);
});

for (const [name, change] of [
  ['variant', { id: 'other' }], ['seller', { seller: { id: 'other' } }],
  ['listing', { seller_product_id: 'other' }], ['offer', { offer_id: 'other' }],
]) test('D5A ignores wrong ' + name, async () => {
  const rows = pendingMonitor();
  const result = await enrich(rows, async () => normalize(cluster('Monitor', { ...change, specifications: { refresh_rate: 165 } })));
  assert.equal(result.metrics.bound, 0);
  assert.deepEqual(result.candidates, rows);
});

test('D5A skips matches, rejected rows, estimate-only gaps and disabled enrichment', async t => {
  const rows = normalize(cluster('144Hz Monitor'), cluster('Monitor', cost(10000)), cluster('120Hz Monitor'));
  const result = await enrich(rows, async () => assert.fail('unnecessary detail'));
  assert.equal(result.metrics.requests, 0);
  const post = await testRouter(t, { settings: enrichment, search: async () => rows });
  const body = await (await post({ query: 'Monitor under $100 including shipping' })).json();
  assert.equal(body.enrichment.requests, 0);
  let calls = 0;
  const disabled = await testRouter(t, { settings: {}, search: async () => { calls++; return pendingMonitor(); } });
  await disabled({ query: monitor });
  assert.equal(calls, 1);
});

test('D5A conflicting facts stay unresolved and inferred details cannot prove mandatory features', async () => {
  const rows = normalize(cluster('Monitor', { specifications: { size: '24' } }));
  const { candidates: [row] } = await enrich(rows, async () => normalize(cluster('Monitor',
    { specifications: { size: '27', refresh_rate: 144 } })));
  assert.equal(row.variant.specifications.size, '24');
  assert.equal(assessDiscoveryOffer(row, discoveryConstraints({ query: monitor })).outcome, 'NEEDS_EVIDENCE');
  const inferred = await enrich(pendingMonitor(), async () => normalize(cluster('Monitor',
    { options: [{ name: 'Refresh rate', label: '165Hz' }] })));
  assert.equal(assessDiscoveryOffer(inferred.candidates[0], discoveryConstraints({ query: monitor })).outcome, 'NEEDS_EVIDENCE');
});

test('D5A limits fanout, deduplicates references and preserves partial success', async () => {
  const rows = normalize(...[1, 2, 3, 4].map(i => cluster('Monitor ' + i)));
  let active = 0;
  let peak = 0;
  const ids = [];
  const result = await enrich([rows[0], ...rows], async (_, { variant_id }) => {
    ids.push(variant_id);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, 10));
    active--;
    if (variant_id.endsWith('2')) throw new Error('unavailable');
    return normalize(cluster(variant_id.replace('variant:', '').replace('-', ' '), { specifications: { refresh_rate: 165 } }));
  });
  assert.equal(peak, 2);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3);
  assert.equal(result.metrics.failures, 1);
  assert.equal(result.metrics.bound, 3);
  assert.equal(result.candidates.length, 5);
});

test('D5A stops dispatch on rate limit', async () => {
  const rows = normalize(cluster('Monitor 1'), cluster('Monitor 2'));
  const result = await enrich(rows, async () => { throw Object.assign(new Error(), { code: 'SHOPIFY_RATE_LIMIT' }); },
    { SHOPIFY_DETAIL_CONCURRENCY: 1 });
  assert.equal(result.metrics.requests, 1);
  assert.equal(result.metrics.rate_limited, true);
  assert.deepEqual(result.candidates, rows);
});

test('D5A deadline aborts outstanding work and returns original rows', async () => {
  const rows = pendingMonitor();
  let active;
  const result = await enrich(rows, (_, { signal }) => {
    active = signal;
    return new Promise(resolve => setTimeout(() => resolve([]), 80));
  }, { SHOPIFY_DETAIL_BUDGET_MS: 10 });
  assert.ok(active.aborted && result.metrics.timed_out);
  assert.deepEqual(result.candidates, rows);
});

test('D5A abandonment propagates to in-flight detail requests', async () => {
  const controller = new AbortController();
  let active;
  const work = enrich(pendingMonitor(), (_, { signal }) => {
    active = signal;
    return new Promise(() => {});
  }, {}, controller.signal);
  controller.abort();
  await assert.rejects(work, { name: 'AbortError' });
  assert.ok(active.aborted);
});

for (const [name, change, product] of [
  ['exclusion', {}, byBrand('Logitech')], ['price equality', cost(2000), byBrand('Other')],
]) test('D5A applies ' + name + ' after detail lookup', async t => {
  const post = await testRouter(t, { settings: enrichment, search: async (_, { variant_id }) =>
    normalize(variant_id ? cluster('Wireless Mouse', change, product) : cluster('Wireless Mouse', {}, byBrand(null))) });
  const body = await (await post({ query: 'Wireless mouse under $20 excluding Logitech' })).json();
  assert.equal(body.counts.reject, 1);
  assert.equal(body.counts.shown, 0);
});

test('D5A reserves scarce lookups for mandatory evidence before stock-only gaps', async () => {
  const rows = normalize(cluster('144Hz Monitor', { availability: null }), cluster('Monitor'));
  const calls = [];
  await enrich(rows, async (_, { variant_id }) => { calls.push(variant_id); return []; }, { SHOPIFY_DETAIL_LIMIT: 1 });
  assert.deepEqual(calls, ['variant:Monitor']);
});

test('D5A keeps product-wide specs separate and rejects a known miss despite absent stock', async () => {
  const rows = normalize(cluster('Monitor', { availability: null }));
  const result = await enrich(rows, async () => normalize(cluster('Monitor', { availability: null },
    { specifications: { refresh_rate: 165 } })));
  assert.equal(assessDiscoveryOffer(result.candidates[0], discoveryConstraints({ query: monitor })).outcome, 'NEEDS_EVIDENCE');
  const miss = await enrich(rows, async () => normalize(cluster('Monitor', { availability: null, refresh_rate_hz: 60 })));
  assert.equal(assessDiscoveryOffer(miss.candidates[0], discoveryConstraints({ query: monitor })).outcome, 'REJECT');
});

for (const [name, query, title, description, expected] of [
  ['selected red mechanical switches', red, 'Mechanical Keyboard K68', '<p><strong>Switches</strong>: Featuring red mechanical switches and full rollover.</p>', 'MATCH'],
  ['rechargeable battery statement', rechargeable, 'Bluetooth Mouse M1', '<li><strong>✔Built-In High Quality Rechargeable Lithium Polymer Battery</strong></li>', 'MATCH'],
  ['selected wired earbud statement', 'USB-C headphones', 'Jib® USB C', '<p>This no-frills, wired earbud connects instantly to your phone.</p>', 'MATCH'],
  ['script text', rechargeable, 'Bluetooth Mouse', '<script>Built-in rechargeable battery</script>', 'NEEDS_EVIDENCE'],
  ['image caption metadata', rechargeable, 'Bluetooth Mouse', '<img alt="Built-in rechargeable battery">', 'NEEDS_EVIDENCE'],
  ['negated switch text', red, 'Mechanical Keyboard without Red Switches', '<p>Not equipped with red mechanical switches.</p>', 'NEEDS_EVIDENCE'],
  ['unrelated polling frequency', monitor, 'Monitor, touch sampling 144Hz', '', 'NEEDS_EVIDENCE'],
  ['explicit different brand', except, 'Wireless Mouse', '<p><strong>Brand Name</strong>: Acme</p>', 'MATCH'],
  ['explicit excluded brand', except, 'Wireless Mouse', '<p>Brand: Logitech</p>', 'REJECT'],
  ['unlabeled title brand', except, 'Acme Wireless Mouse', '', 'NEEDS_EVIDENCE'],
]) test('D5B ' + name, () => {
  const [row] = normalize(cluster(title, { description: { plain: description } }, byBrand(null)));
  assert.equal(assessDiscoveryOffer(row, discoveryConstraints({ query })).outcome, expected);
});

test('D5B keeps shared description specifications out of exact variant evidence', () => {
  const copy = { plain: '<p>Featuring red mechanical switches.</p>' };
  const listing = cluster('Mechanical Keyboard', { description: copy }, { description: copy });
  listing.variants.push({ ...listing.variants[0], id: 'second', title: 'Mechanical Keyboard Blue Switches' });
  const [first] = normalize(listing);
  assert.equal(first.variant.description, null);
  assert.equal(first.discovery_provenance.variant_description.status, 'unknown');
  assert.equal(assessDiscoveryOffer(first, discoveryConstraints({ query: red })).outcome, 'NEEDS_EVIDENCE');
});

test('D5B reports contradictory switch evidence independently of missing evidence', () => {
  const [row] = normalize(cluster('Mechanical Keyboard Blue Switches', {
    description: { plain: '<p>Featuring red mechanical switches.</p>' },
  }));
  const result = assessDiscoveryOffer(row, discoveryConstraints({ query: red }));
  assert.equal(result.outcome, 'NEEDS_EVIDENCE');
  assert.ok(result.reasons.some(reason => reason.code === 'REQUIRED_CONFLICT' && reason.field === 'switch_type'));
});

test('D6 preferred brand and connectivity score before display limit', async t => {
  const post = await testRouter(t, { search: async () => normalize(cluster('Wired Mouse'),
    cluster('Bluetooth Mouse', {}, byBrand('Orbit'))) });
  for (const preference of ['Orbit', 'Bluetooth']) {
    const body = await (await post({ query: 'Mouse preferably ' + preference, limit: 1 })).json();
    assert.equal(body.counts.match, 2);
    assert.equal(body.matches[0].brand, 'Orbit');
    assert.equal(body.matches[0].ranking.components.preference, 1);
    assert.equal(body.recommended_offer_id, body.matches[0].offer_id);
  }
});

test('D6 discloses unavailable sales and excludes unresolved listings from recommendation', async t => {
  const post = await testRouter(t, { search: async () => normalize(cluster('Mouse'), cluster('Wireless Mouse')) });
  const result = await (await post({ query: 'Best-selling wireless mouse' })).json();
  assert.equal(result.ranking_mode, 'review_popularity');
  assert.ok(result.warnings.some(warning => warning.code === 'SALES_UNAVAILABLE'));
  assert.equal(result.needs_evidence[0].ranking, undefined);
  const empty = await (await post({ query: 'Bluetooth mouse' })).json();
  assert.equal(empty.recommended_offer_id, null);
});

test('D6.1 shipping changes ranking without changing mandatory price evidence', async t => {
  const estimate = amount => ({ fulfillment: { methods: [{ type: 'shipping', options: [
    { title: 'Standard', total: { amount, currency: 'USD' } },
  ] }] } });
  const post = await testRouter(t, { search: async () => normalize(
    cluster('Budget Mouse', { ...cost(999), ...estimate(1500) }),
    cluster('Standard Mouse', { ...cost(1899), ...estimate(0) }),
    cluster('Boundary Mouse', { ...cost(2000), ...estimate(0) })) });
  const result = async query => (await post({ query })).json();
  const balanced = await result('Mouse under $20');
  assert.deepEqual(balanced.matches.map(row => row.price_cents), [1899, 999]);
  assert.equal(balanced.counts.reject, 1);
  assert.equal((await result('Cheapest mouse under $20')).matches[0].price_cents, 999);
  assert.equal((await result('Mouse up to $20')).counts.match, 3);
  const payable = await result('Mouse under $30 including tax and shipping');
  assert.equal(payable.counts.match, 0);
  assert.equal(payable.counts.needs_evidence, 3);
  assert.equal(payable.recommended_offer_id, null);
});

test('retailer restrictions reject unsupported domains and return scoped empty results without broadening', async t => {
  let calls = 0;
  const post = await testRouter(t, {
    settings: { CHANNEL3_DISCOVERY_RETAILERS: ['amazon.com', 'target.com'] },
    search: async (_, options) => {
      calls++;
      assert.deepEqual(options.allowed_domains, ['amazon.com', 'target.com']);
      return normalize(cluster('Wireless mouse'));
    },
  });
  assert.equal((await post({ query: 'mouse', retailers: ['unknown.com'] })).status, 400);
  assert.equal(calls, 0);
  const response = await post({ query: 'mouse', retailers: ['target.com', 'amazon.com', 'amazon.com'] });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.retailers.selected, ['amazon.com', 'target.com']);
  assert.deepEqual(body.matches, []);
  assert(body.warnings.some(warning => warning.code === 'NO_SELECTED_RETAILER_OFFERS'));
  assert.equal(calls, 1);
});

test('no retailer selection omits website restrictions and displays offers outside the configured choices', async t => {
  const discovery = createDiscovery({
    settings: { CHANNEL3_API_KEY: 'fixture', CHANNEL3_API_URL: 'https://offline.invalid', CHANNEL3_REGION: 'US' },
    merchants: () => [],
    fetchImpl: async (_, init) => {
      assert.equal(JSON.parse(init.body).filters?.website_ids, undefined);
      return Response.json({ products: [{ id: 'other-mouse', title: 'Wireless Mouse', offers: [{
        domain: 'retailer.example.com', url: 'https://buy.trychannel3.com/fixture',
        price: { amount: 19.99, currency: 'USD' }, availability: 'InStock',
      }] }] });
    },
  });
  const post = await testRouter(t, { search: discovery.searchProducts, settings: { CHANNEL3_DISCOVERY_RETAILERS: ['amazon.com'] } });
  const response = await post({ query: 'Wireless mouse under $20' });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.retailers.selected, []);
  assert.equal(body.matches[0].retailer.domain, 'retailer.example.com');
  assert.equal(body.matches[0].checkout_eligible, false);
});

test('Channel3 quota responses remain generic and include retry guidance', async t => {
  const post = await testRouter(t, { search: async query => {
    throw Object.assign(new Error('private diagnostics'), {
      code: query === 'mouse' ? 'CHANNEL3_RATE_LIMIT' : 'CHANNEL3_CREDITS', retryAt: Date.now() + 5000,
    });
  } });
  const limited = await post({ query: 'mouse' });
  assert.equal(limited.status, 429);
  assert(Number(limited.headers.get('retry-after')) > 0);
  const credits = await post({ query: 'keyboard' });
  assert.equal(credits.status, 503);
  assert((await credits.json()).warnings.some(warning => warning.code === 'DISCOVERY_CREDIT_LIMIT'));
});
