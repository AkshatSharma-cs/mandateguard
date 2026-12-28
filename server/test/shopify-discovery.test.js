import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { createDiscovery } from '../src/catalogue/discovery.js';
import { createShopifySearch, shopifyProfile } from '../src/catalogue/providers/shopify.js';

const settings = { NODE_ENV: 'development', SHOPIFY_DISCOVERY_ENABLED: true, INCLUDE_DEMO_LISTINGS: true };
const cap = { discovery_only: true, max_price_cents: 2000, max_price_comparator: 'LT' };
const exampleUrl = 'https://merchant.example.com/products/mouse?variant=1&_gsid=abc&utm_source=shopify';
const checkoutUrl = 'https://merchant.example.com/buy/1:1?_gsid=abc';
const media = [{ type: 'image', url: 'https://cdn.example.com/mouse.png', alt_text: 'Black mouse' }];
const retailSeller = { id: 'gid://shopify/Shop/1', name: 'Example Merchant', domain: 'example.myshopify.com' };

function variant(changes = {}) {
  return { id: 'gid://shopify/ProductVariant/1', seller_product_id: 'gid://shopify/Product/15',
    title: 'Black wireless mouse', url: exampleUrl, checkout_url: checkoutUrl, seller: retailSeller,
    price: { amount: 1499, currency: 'USD' }, availability: { available: true },
    options: [{ name: 'Color', label: 'Black' }], condition: ['new'], media,
    rating: { value: 4.6, count: 21 },
    fulfillment: { methods: [{ type: 'shipping', options: [{ total: { amount: 399, currency: 'USD' } }] }] },
    ...changes };
}

function cluster(...variants) {
  return { id: 'gid://shopify/p/mouse', title: 'Wireless mouse', brand: 'Example', model: 'M1', media,
    description: { plain: 'A wireless mouse with a USB receiver' }, specifications: { dpi: 1200 },
    metadata: { top_features: ['USB receiver'] }, variants };
}

function response(payload) {
  return Response.json({ jsonrpc: '2.0', id: 1, result: { structuredContent: {
    ucp: { status: 'success' }, ...payload,
  } } });
}

function setup(...products) {
  const requests = [];
  const discovery = createDiscovery({ settings,
    catalogueProducts: () => { assert.fail('Shopify preview must not read demo listings'); },
    fetchImpl: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return response({ products });
    },
  });
  return { search: (options = {}) => discovery.searchProducts('wireless mouse', { ...cap, ...options }), requests };
}

test('Shopify preview requests US/USD and preserves attributable offer, seller and field evidence', async () => {
  const { search, requests } = setup(cluster(variant()));
  const [value] = await search({ limit: 1, allowed_domains: ['example.com'] });
  const [{ url, init, body }] = requests;
  assert.equal(url, 'https://catalog.shopify.com/api/ucp/mcp');
  assert.equal(init.redirect, 'error');
  assert.equal(body.params.name, 'search_catalog');
  assert.deepEqual(body.params.arguments.catalog, {
    query: 'wireless mouse', context: { address_country: 'US', currency: 'USD' },
    filters: { available: true, price: { max: 1999 }, shops: ['example.com'] }, pagination: { limit: 1 },
  });
  assert.equal(value.product.id, 'gid://shopify/p/mouse');
  assert.equal(value.product.model, 'M1');
  assert.equal(value.product.brand, 'Example');
  assert.equal(value.variant.id, 'gid://shopify/ProductVariant/1');
  assert.equal(value.offer.id, value.product_id);
  assert.equal(value.offer.listing_id, 'gid://shopify/Product/15');
  assert.equal(value.retailer.id, 'merchant.example.com');
  assert.deepEqual(value.seller, { id: retailSeller.id, name: retailSeller.name, verified: false });
  assert.equal(value.offer.price.amount, 1499);
  assert.equal(value.url, exampleUrl);
  assert.equal(value.offer.checkout_url, checkoutUrl);
  assert.equal(value.image_url, media[0].url);
  assert.equal(value.variant.rating.count, 21);
  assert.equal(value.offer.shipping_estimates[0].options[0].total.amount, 399);
  assert.deepEqual(value.specifications, { dpi: 1200 });
  assert.equal(value.category, null);
  assert.equal(value.discovery_provenance.options.status, 'inferred');
  assert.equal(value.discovery_provenance.shipping.status, 'estimated');
  assert.equal(value.discovery_provenance.price.observed_at, null);
  assert.ok(Number.isFinite(Date.parse(value.retrieved_at)));
  assert.equal(value.observed_at, null);
  assert.equal(value.checkout_eligible, false);
  assert.equal(value.discovery_only, true);
  assert.equal(value.first_party, false);
  assert.equal(value.seller_verified, false);
  assert.ok(!('trust_evidence' in value) && !('proposal' in value) && !('checkout_url' in value));
});

test('Shopify retains distinct offers and same-merchant variants and drops conflicting copies', async () => {
  const secondMerchant = variant({ seller: { ...retailSeller, id: 'gid://shopify/Shop/2' },
    url: 'https://partner.example.org/products/mouse?variant=1' });
  const secondVariant = variant({ id: 'gid://shopify/ProductVariant/2', options: [{ name: 'Color', label: 'White' }] });
  const thirdVariant = variant({ id: 'gid://shopify/ProductVariant/3' });
  const conflict = { ...thirdVariant, price: { amount: 2300, currency: 'USD' } };
  const { search } = setup(cluster(variant(), secondMerchant, secondVariant, thirdVariant), cluster(conflict));
  const rows = await search();
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(row => row.offer.id)).size, 3);
  assert.equal(new Set(rows.map(row => row.variant.id)).size, 2);
  assert.equal(new Set(rows.map(row => row.offer.seller_id)).size, 2);
});

for (const [name, input] of [
  ['foreign currency', { price: { amount: 799, currency: 'INR' } }],
  ['unsupported currency', { price: { amount: 799, currency: 'XXX' } }],
  ['fractional minor units', { price: { amount: 14.99, currency: 'USD' } }],
  ['strict price boundary', { price: { amount: 2000, currency: 'USD' } }],
  ['over-budget provider offer', { price: { amount: 2099, currency: 'USD' } }],
  ['out-of-stock offer', { availability: { available: false } }],
  ['missing listing URL', { url: null }],
  ['checkout URL also supplied as listing URL', { url: checkoutUrl }],
  ['invalid variant ID', { id: null }],
]) {
  test(`Shopify rejects ${name}`, async () => {
    const { search } = setup(cluster(variant(input)));
    assert.deepEqual(await search(), []);
  });
}

test('Shopify preserves unknowns, enforces allowed domains and permits an inclusive price boundary', async () => {
  const { search } = setup(cluster(variant({ rating: undefined, fulfillment: undefined,
    seller: undefined, price: { amount: 2000, currency: 'USD' }, observed_at: '2024-08-01T10:00:00Z' })));
  const [value] = await search({ max_price_comparator: 'LTE' });
  assert.equal(value.variant.rating, null);
  assert.equal(value.offer.shipping_estimates, null);
  assert.equal(value.seller.id, null);
  assert.equal(value.seller.verified, false);
  assert.equal(value.discovery_provenance.seller.status, 'unknown');
  assert.equal(value.discovery_provenance.price.observed_at, '2024-08-01T10:00:00.000Z');
  assert.deepEqual(await search({ max_price_comparator: 'LTE', allowed_domains: ['other.example.com'] }), []);
});

test('Shopify detail selects only the exact returned variant', async () => {
  const selected = variant({ id: 'gid://shopify/ProductVariant/2' });
  const discovery = createDiscovery({ settings, fetchImpl: async (_, init) => {
    const { params } = JSON.parse(init.body);
    assert.equal(params.name, 'get_product');
    assert.equal(params.arguments.catalog.id, selected.id);
    return response({ product: cluster(variant(), selected) });
  } });
  const rows = await discovery.searchProducts('', { ...cap, variant_id: selected.id });
  assert.deepEqual(rows.map(row => row.variant.id), [selected.id]);
});

test('Shopify fails closed on a malformed envelope, tool error or non-JSON body', async () => {
  for (const fixture of [
    () => response({ products: {} }),
    () => response({ ucp: { status: 'error' }, products: [cluster(variant())] }),
    () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32001 } }),
    () => new Response('invalid json'),
  ]) {
    const { searchProducts } = createDiscovery({ settings, fetchImpl: async () => fixture() });
    await assert.rejects(searchProducts('mouse', cap), { code: 'SHOPIFY_RESPONSE' });
  }
});

test('Shopify timeout and cancellation abort the single request', async () => {
  const calls = [];
  const fetchImpl = async (_, { signal }) => {
    calls.push(signal);
    await wait(1000, null, { signal });
  };
  const search = createShopifySearch({ settings, fetchImpl, timeoutMs: 10 });
  await assert.rejects(search('mouse'), { code: 'SHOPIFY_TIMEOUT' });
  assert.ok(calls[0].aborted);

  const controller = new AbortController();
  const lookup = search('mouse', { signal: controller.signal });
  controller.abort();
  await assert.rejects(lookup, { name: 'AbortError' });
  await assert.rejects(search('mouse', { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls.length, 2);
});

test('Shopify exposes rate limiting, honors Retry-After and submits no automatic retry', async () => {
  let now = 1000;
  let calls = 0;
  const search = createShopifySearch({ settings, clock: () => now, fetchImpl: async () => {
    calls += 1;
    return new Response(null, { status: 429, headers: { 'retry-after': '5' } });
  } });
  await assert.rejects(search('mouse'), { code: 'SHOPIFY_RATE_LIMIT', retryAt: 6000 });
  await assert.rejects(search('keyboard'), { code: 'SHOPIFY_RATE_LIMIT', retryAt: 6000 });
  assert.equal(calls, 1);
  now = 6000;
  await assert.rejects(search('keyboard'), { code: 'SHOPIFY_RATE_LIMIT', retryAt: 11000 });
  assert.equal(calls, 2);
});

test('Shopify sample profile is development-only', () => {
  const sample = shopifyProfile(settings);
  assert.match(sample, /^https:\/\/shopify\.dev\//);
  for (const profile of [undefined, sample, 'http://merchant.example.com/profile', 'https://localhost/profile']) {
    assert.throws(() => shopifyProfile({ NODE_ENV: 'production', SHOPIFY_UCP_PROFILE_URL: profile }),
      /SHOPIFY_UCP_PROFILE_URL/);
  }
  const productionProfile = 'https://example.com/profile.json';
  assert.equal(shopifyProfile({ NODE_ENV: 'production', SHOPIFY_UCP_PROFILE_URL: productionProfile }), productionProfile);
});

test('Existing calls stay on Channel3 or curated discovery when Shopify is enabled', async () => {
  const demo = { product_id: 'p_demo', merchant_id: 'm_demo', title: 'Demo mouse', description: 'Mouse',
    category: 'mouse', price_cents: 1000, currency: 'USD' };
  const args = { settings: { ...settings, CHANNEL3_API_KEY: 'fixture-key', CHANNEL3_API_URL: 'https://channel3.example.com' },
    catalogueProducts: () => [demo], merchants: () => [], fetchImpl: async url => {
      assert.equal(url, 'https://channel3.example.com/v1/search');
      return Response.json({ products: [{ id: 'product-1', title: 'Retail mouse',
        offers: [{ url: exampleUrl, price: { amount: 1899, currency: 'USD' } }] }] });
    } };
  const channel3 = createDiscovery(args);
  const live = await channel3.searchProducts('mouse');
  assert.deepEqual(new Set(live.map(value => value.source)), new Set(['channel3', 'curated']));
  assert.equal(channel3.getDiscoveryStatus().provider, 'channel3');
  const curated = createDiscovery({ ...args, settings });
  const local = await curated.searchProducts('mouse');
  assert.deepEqual(local.map(value => value.source), ['curated']);
  const disabled = createDiscovery({ ...args, settings: { ...settings, SHOPIFY_DISCOVERY_ENABLED: false } });
  assert.deepEqual(await disabled.searchProducts('mouse', cap), []);
});

test('Shopify preserves scoped dimensions, connectivity and clock provenance independently of inferred metadata', async () => {
  const product = cluster(variant({ dimensions: { width_mm: 45, height_mm: 25, brand: 'not a manufacturer' },
    connectivity: 'Bluetooth', specifications: { weight_g: 65 }, metadata: { rechargeable: true } }));
  product.manufacturer = { name: 'Maker' };
  product.observed_at = '2024-09-01T00:00:00Z';
  const [row] = await setup(product).search();
  assert.equal(row.product.manufacturer, 'Maker');
  assert.deepEqual(row.variant.specifications, { width_mm: 45, height_mm: 25, weight_g: 65, connectivity: 'Bluetooth' });
  assert.deepEqual(row.product.specifications, { dpi: 1200 });
  assert.equal(row.discovery_provenance.product_specifications.observed_at, '2024-09-01T00:00:00.000Z');
  assert.equal(row.discovery_provenance.variant_specifications.observed_at, null);
  assert.equal(row.discovery_provenance.features.status, 'inferred');
});

// Batch 3: public preview combines live providers, never the internal curated catalogue.
test('multi-provider preview preserves valid Channel3 offers when Shopify fails, without synthetic fallback', async () => {
  const discovery = createDiscovery({ settings: { ...settings, SHOPIFY_DISCOVERY_ENABLED: true,
    CHANNEL3_API_KEY: 'fixture', CHANNEL3_API_URL: 'https://channel3.example.com' }, merchants: () => [],
    catalogueProducts: () => { throw Error('Public search must not read curated products'); },
    fetchImpl: async url => {
      if (url.includes('shopify')) throw Error('Unavailable');
      return Response.json({ products: [{ id: 'c3', title: 'Wireless mouse', brand: 'Logitech',
        specifications: { connectivity: 'Bluetooth' }, images: [{ url: 'https://cdn.example.com/mouse.jpg' }],
        offers: [{ url: 'https://retailer.example.com/mouse', variant_id: 'black', availability: 'in stock',
          merchant: { name: 'Retailer' }, price: { price: 19.99, currency: 'USD' } }] }] });
    } });
  const products = await discovery.searchProducts('Wireless mouse under $20', cap);
  assert.equal(products.length, 1);
  assert.equal(products[0].source, 'channel3');
  assert.equal(products[0].price_cents, 1999);
  assert.equal(products[0].seller.verified, false);
  assert.equal(products[0].discovery_provenance.seller.status, 'unknown');
  assert.equal(products[0].image_url, 'https://cdn.example.com/mouse.jpg');
  assert.equal(products.providerWarnings[0].code, 'PROVIDER_PARTIAL_FAILURE');
});
test('all live providers disabled never returns curated offers', async () => {
  const discovery = createDiscovery({ settings: { ...settings, SHOPIFY_DISCOVERY_ENABLED: false, CHANNEL3_API_KEY: '' },
    fetchImpl: () => { throw Error('No request expected'); } });
  assert.deepEqual(await discovery.searchProducts('mouse', cap), []);
});
