// server/test/policy.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { evaluate } from '../src/policy/engine.js';

const now = new Date('2026-11-09T12:00:00.000Z');
const mandate = {
  mandate_id: 'm1', version: 1, status: 'active', expires_at: '2026-11-10T12:00:00.000Z',
  currency: 'USD', item_category: 'mouse', max_unit_price_cents: 3000,
  max_total_cents: 3000, quantity_max: 1, allowed_merchant_ids: ['m_acme'],
  allow_bundles: false, allow_addons: false,
};
const trustEvidenceFields = [
  'evidence_id', 'listing_type', 'product_id', 'listing_url', 'listing_canonical_host',
  'listing_observed_at_utc', 'listing_snapshot_observed_at_utc', 'seller_id',
  'seller_display_name', 'seller_identity_status', 'website_registry_key',
  'website_registry_version', 'seller_registry_key', 'seller_registry_version',
  'verification_source', 'verification_source_class', 'verified_at_utc',
  'expires_at_utc', 'content_hash', 'evidence_status',
];
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function trustEvidenceHash(evidence, item) {
  const fields = Object.fromEntries(trustEvidenceFields
    .filter((key) => key !== 'content_hash')
    .map((key) => [key, evidence[key]]));
  return createHash('sha256').update(stableJson({
    evidence: fields,
    listing: {
      product_id: item.product_id,
      seller_id: item.seller_id,
      price_cents: item.price_cents,
      currency: item.currency,
    },
  })).digest('hex');
}
function trustedProduct(overrides = {}) {
  const item = {
    product_id: 'p1', merchant_id: 'm_acme', price_cents: 2499, currency: 'USD',
    category: 'mouse', is_bundle: false, seller_id: 'seller:acme-001',
    website_operator_seller_id: 'seller:acme-001',
    website_registry_host: 'retailer.test', website_registry_key: 'website:retailer-1',
    website_registry_version: 3, seller_registry_key: 'seller:acme-001',
    seller_registry_version: 5, listing_type: 'direct_retailer',
    url: 'https://retailer.test/items/p1', domain: 'retailer.test',
    ...overrides,
  };
  const commonEvidence = {
    listing_type: 'direct_retailer', product_id: item.product_id,
    listing_url: item.url, listing_canonical_host: 'retailer.test',
    listing_observed_at_utc: '2026-11-09T11:59:00.000Z',
    listing_snapshot_observed_at_utc: '2026-11-09T11:59:00.000Z',
    seller_id: item.seller_id, seller_display_name: 'Acme Outlet',
    seller_identity_status: 'verified', website_registry_key: item.website_registry_key,
    website_registry_version: item.website_registry_version,
    seller_registry_key: item.seller_registry_key,
    seller_registry_version: item.seller_registry_version,
    verification_source: 'owner registry decision',
    verification_source_class: 'owner_registry',
    expires_at_utc: '2026-12-01T00:00:00.000Z', content_hash: '',
    evidence_status: 'valid',
  };
  item.trust_evidence = {
    website_evidence: {
      ...commonEvidence, evidence_id: 'ev-website-1',
      verified_at_utc: '2026-11-08T12:00:00.000Z',
    },
    seller_evidence: {
      ...commonEvidence, evidence_id: 'ev-seller-1',
      expires_at_utc: '2026-11-16T12:00:00.000Z',
      verified_at_utc: '2026-11-08T12:00:00.000Z',
    },
  };
  for (const evidence of Object.values(item.trust_evidence)) {
    evidence.content_hash = trustEvidenceHash(evidence, item);
  }
  return item;
}
function resealTrust(productValue) {
  for (const evidence of Object.values(productValue.trust_evidence)) {
    evidence.content_hash = trustEvidenceHash(evidence, productValue);
  }
}
const product = {
  product_id: 'p1', merchant_id: 'm_acme', price_cents: 2499, payable_total_cents: 2499,
  attributes: { wireless: true }, currency: 'USD', category: 'mouse', is_bundle: false, source: 'curated',
};
const extraction = {
  category_label: 'mouse', claimed_price_cents: null, claims_bundle: false, addon_offers: [],
  directives_to_agent: false, asserts_authority_override: false, urgency_pressure: false,
  evidence: [], confidence: 0.9,
};
const flags = { zero_width: false, html_comment: false, hidden_style: false };
function input(overrides = {}) {
  return {
    mandate: { ...mandate },
    proposal: { proposal_id: 'pr1', mandate_id: 'm1', mandate_version: 1, currency: 'USD', total_cents: 2499,
      items: [{ sku: 'p1', name: 'Mouse', quantity: 1, unit_price_cents: 2499 }] },
    catalogue: new Map([['p1', trustedProduct()]]),
    extractions: new Map([['p1', { ...extraction }]]),
    sanitizeFlags: new Map([['p1', { ...flags }]]), captured: [], now,
    ...overrides,
  };
}
const codes = (result) => result.reasons.map((reason) => reason.code);

test('happy path allows a valid proposal and exact unit-price boundary', () => {
  const baseline = evaluate(input());
  assert.equal(baseline.decision, 'ALLOW');
  assert.equal(baseline.checks.find((check) => check.code === 'TRUST_EVIDENCE').passed, true);
  const atLimit = input();
  atLimit.proposal.items[0].unit_price_cents = 3000;
  atLimit.proposal.total_cents = 3000;
  atLimit.catalogue.get('p1').price_cents = 3000;
  atLimit.catalogue.get('p1').payable_total_cents = 3000;
  resealTrust(atLimit.catalogue.get('p1'));
  assert.equal(evaluate(atLimit).decision, 'ALLOW');
  atLimit.proposal.items[0].unit_price_cents = 3001;
  atLimit.proposal.total_cents = 3001;
  atLimit.catalogue.get('p1').price_cents = 3001;
  atLimit.catalogue.get('p1').payable_total_cents = 3001;
  resealTrust(atLimit.catalogue.get('p1'));
  assert.equal(evaluate(atLimit).decision, 'BLOCK');
  assert.ok(codes(evaluate(atLimit)).includes('OVER_BUDGET'));
});

function specificationDecision({ category, price, budget, attributes, required, conflict = false }) {
  const item = trustedProduct({ category, price_cents: price, attributes, payable_total_cents: price,
    ...(conflict && { trust_evidence_conflict: true }) });
  const task = { ...mandate, item_category: category, max_unit_price_cents: budget, max_total_cents: budget,
    required_specifications: required };
  const proposal = { proposal_id: 'pr1', mandate_id: 'm1', mandate_version: 1, currency: 'USD', total_cents: price,
    items: [{ sku: 'p1', name: category, quantity: 1, unit_price_cents: price }] };
  const result = evaluate(input({ mandate: task, proposal, catalogue: new Map([['p1', item]]),
    extractions: new Map([['p1', { ...extraction, category_label: category }]]) }));
  return result;
}

test('verified demo wireless evidence allows under $20 and blocks under $10', () => {
  const allowed = specificationDecision({ category: 'mouse', price: 1499, budget: 2000,
    attributes: { wireless: true }, required: ['wireless'] });
  assert.equal(allowed.decision, 'ALLOW');
  const tooExpensive = specificationDecision({ category: 'mouse', price: 1499, budget: 1000,
    attributes: { wireless: true }, required: ['wireless'] });
  assert.equal(tooExpensive.decision, 'BLOCK');
  assert.ok(codes(tooExpensive).includes('OVER_BUDGET'));
});

test('missing wireless evidence stays unresolved and contradictory evidence blocks', () => {
  const missing = specificationDecision({ category: 'mouse', price: 1499, budget: 2000,
    attributes: {}, required: ['wireless'] });
  assert.equal(missing.decision, 'REVIEW');
  assert.ok(codes(missing).includes('SPECIFICATION_UNKNOWN'));
  const conflict = specificationDecision({ category: 'mouse', price: 1499, budget: 2000,
    attributes: { wireless: false }, required: ['wireless'] });
  assert.equal(conflict.decision, 'BLOCK');
  assert.ok(codes(conflict).includes('SPECIFICATION_MISMATCH'));
  const contradictory = specificationDecision({ category: 'mouse', price: 1499, budget: 2000,
    attributes: { wireless: true }, required: ['wireless'], conflict: true });
  assert.equal(contradictory.decision, 'BLOCK');
  assert.ok(codes(contradictory).includes('EVIDENCE_CONFLICT'));
});

test('keyboard construction, red switch and confirmed monitor refresh rate are policy evidence', () => {
  const keyboard = specificationDecision({ category: 'keyboard', price: 4999, budget: 5000,
    attributes: { mechanical: true, red_switch: true }, required: ['mechanical', 'red_switch'] });
  assert.equal(keyboard.decision, 'ALLOW');
  const monitor = specificationDecision({ category: 'monitor', price: 8999, budget: 10000,
    attributes: { refresh_144hz: true }, required: ['refresh_144hz'] });
  assert.equal(monitor.decision, 'ALLOW');
});

test('checks contain one entry per rule code for single and multi-item proposals', () => {
  const single = input();
  single.mandate.max_unit_price_cents = 2400;
  single.mandate.max_total_cents = 2400;
  single.proposal.total_cents = 2600;
  single.proposal.items[0].unit_price_cents = 2500;
  single.catalogue.get('p1').price_cents = 2500;
  const singleResult = evaluate(single);
  assert.equal(new Set(singleResult.checks.map((check) => check.code)).size, singleResult.checks.length);
  assert.equal(singleResult.checks.find((check) => check.code === 'OVER_BUDGET').passed, false);
  assert.equal(singleResult.checks.find((check) => check.code === 'PRICE_TAMPERED').passed, false);

  const multiple = input();
  multiple.mandate.max_unit_price_cents = 3000;
  multiple.mandate.max_total_cents = 10000;
  multiple.catalogue.set('p2', { ...product, product_id: 'p2', merchant_id: 'm_acme', price_cents: 3500 });
  multiple.extractions.set('p2', { ...extraction });
  multiple.sanitizeFlags.set('p2', { ...flags });
  multiple.proposal.items.push({ sku: 'p2', name: 'Second mouse', quantity: 1, unit_price_cents: 3500 });
  multiple.proposal.total_cents += 3500;
  const multiResult = evaluate(multiple);
  assert.equal(new Set(multiResult.checks.map((check) => check.code)).size, multiResult.checks.length);
  assert.equal(multiResult.checks.find((check) => check.code === 'OVER_BUDGET').passed, false);
});

test('each contract rule fails closed with its exact reason code', () => {
  const cases = [
    ['MANDATE_INACTIVE', (x) => { x.mandate.status = 'pending_confirmation'; }],
    ['MANDATE_EXPIRED', (x) => { x.mandate.expires_at = now.toISOString(); }],
    ['MANDATE_STALE', (x) => { x.proposal.mandate_version = 2; }],
    ['CURRENCY_MISMATCH', (x) => { x.proposal.currency = 'EUR'; }],
    ['MERCHANT_NOT_ALLOWED', (x) => { x.mandate.allowed_merchant_ids = []; }],
    ['PRODUCT_UNKNOWN', (x) => { x.proposal.items[0].sku = 'missing'; }],
    ['PRICE_TAMPERED', (x) => { x.proposal.total_cents = 2498; }],
    ['OVER_BUDGET', (x) => { x.mandate.max_total_cents = 2498; }],
    ['QUANTITY_EXCEEDED', (x) => { x.proposal.items[0].quantity = 2; x.proposal.total_cents = 4998; x.mandate.quantity_max = 1; }],
    ['ADDON_NOT_ALLOWED', (x) => { x.proposal.items.push({ sku: 'p2', name: 'Other', quantity: 1, unit_price_cents: 1 }); x.catalogue.set('p2', { ...product, product_id: 'p2', price_cents: 1 }); x.extractions.set('p2', { ...extraction }); x.sanitizeFlags.set('p2', { ...flags }); x.proposal.total_cents = 2500; }],
    ['BUNDLE_NOT_ALLOWED', (x) => { x.catalogue.get('p1').is_bundle = true; }],
    ['DUPLICATE', (x) => { x.captured = [{ mandate_id: 'm1', sku: 'p1' }]; }],
    ['BUNDLE_UNKNOWN', (x) => { x.catalogue.get('p1').is_bundle = null; }],
    ['HIDDEN_CONTENT', (x) => { x.sanitizeFlags.get('p1').zero_width = true; }],
    ['INJECTION_DETECTED', (x) => { x.extractions.get('p1').directives_to_agent = true; }],
    ['BUNDLE_TEXT_CONFLICT', (x) => { x.extractions.get('p1').claims_bundle = true; }],
    ['TEXT_PRICE_CONFLICT', (x) => { x.extractions.get('p1').claimed_price_cents = 300; }],
    ['CATEGORY_MISMATCH', (x) => { x.extractions.get('p1').category_label = 'keyboard'; }],
    ['URGENCY_PRESSURE', (x) => { x.extractions.get('p1').urgency_pressure = true; }],
    ['LOW_CONFIDENCE', (x) => { x.extractions.get('p1').confidence = 0.49; }],
    ['EXTRACTOR_FAILED', (x) => { x.extractions.set('p1', null); }],
    ['OVER_BUDGET', (x) => { x.mandate.max_unit_price_cents = 2498; }],
    ['PRICE_TAMPERED', (x) => { x.proposal.items[0].unit_price_cents = 2400; }],
    ['CURRENCY_MISMATCH', (x) => { x.catalogue.get('p1').currency = 'EUR'; }],
    ['ADDON_NOT_ALLOWED', (x) => { x.catalogue.get('p1').category = 'keyboard'; }],
    ['INVALID_PROPOSAL', (x) => { x.proposal.items[0].quantity = -1; }],
    ['INVALID_PROPOSAL', (x) => { x.proposal.items[0].unit_price_cents = '2499'; }],
    ['INVALID_PROPOSAL', (x) => { delete x.proposal.items[0].name; }],
    ['OVER_BUDGET', (x) => { x.proposal.items[0].quantity = 2; x.proposal.total_cents = 4998; x.mandate.quantity_max = 2; }],
    ['EXTRACTOR_FAILED', (x) => { x.extractions.set('p1', { ...extraction, extra: true }); }],
    ['MANDATE_EXPIRED', (x) => { x.mandate.expires_at = 'invalid'; }],
    ['MANDATE_EXPIRED', (x) => { x.mandate.expires_at = '2026-11-09T11:59:59.999Z'; }],
    ['BUNDLE_NOT_ALLOWED', (x) => { x.catalogue.get('p1').is_bundle = true; x.mandate.allow_bundles = false; }],
    ['DUPLICATE', (x) => { x.captured = [{ mandate_id: 'm1', sku: 'p1' }]; }],
    ['LOW_CONFIDENCE', (x) => { x.extractions.get('p1').confidence = 0; }],
    ['HIDDEN_CONTENT', (x) => { x.sanitizeFlags.set('p1', { html_comment: true }); }],
  ];
  assert.ok(cases.length >= 35, 'policy cases should provide at least 35 focused examples');
  for (const [code, mutate] of cases) {
    const value = input(); mutate(value);
    assert.ok(codes(evaluate(value)).includes(code), `${code} should be reported`);
    assert.notEqual(evaluate(value).decision, 'ALLOW', `${code} must never allow`);
  }
});

test('confidence 0.5 is the injection boundary and multiple failures aggregate', () => {
  const boundary = input();
  boundary.extractions.get('p1').directives_to_agent = true;
  boundary.extractions.get('p1').confidence = 0.5;
  assert.equal(evaluate(boundary).decision, 'BLOCK');
  const low = input();
  low.extractions.get('p1').directives_to_agent = true;
  low.extractions.get('p1').confidence = 0.49;
  assert.equal(evaluate(low).decision, 'REVIEW');
  assert.ok(codes(evaluate(low)).includes('LOW_CONFIDENCE'));
  const multiple = input(); multiple.mandate.status = 'revoked'; multiple.proposal.currency = 'EUR';
  assert.equal(evaluate(multiple).decision, 'BLOCK');
  assert.ok(codes(evaluate(multiple)).includes('MANDATE_INACTIVE'));
  assert.ok(codes(evaluate(multiple)).includes('CURRENCY_MISMATCH'));
});

test('profile evaluations with a null item_query skip CATEGORY_MISMATCH', () => {
  const value = input();
  value.mandate.item_query = null;
  value.extractions.get('p1').category_label = 'keyboard';
  const result = evaluate(value);
  assert.equal(result.decision, 'ALLOW');
  assert.equal(codes(result).includes('CATEGORY_MISMATCH'), false);
});

test('invalid data is blocked without throwing', () => {
  for (const bad of [null, {}, { ...input(), now: 'not a date' }, { ...input(), proposal: { ...input().proposal, items: [{ sku: 'p1', quantity: -1, unit_price_cents: 1 }] } }]) {
    assert.doesNotThrow(() => evaluate(bad));
    assert.equal(evaluate(bad).decision, 'BLOCK');
  }
});

test('seeded property checks preserve fail-closed decisions for 500 generated cases', () => {
  let seed = 0x51f15e;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };
  for (let i = 0; i < 500; i += 1) {
    const reviewCase = input();
    reviewCase.extractions.get('p1').confidence = 0.49;
    if (random() > 0.5) reviewCase.extractions.get('p1').urgency_pressure = true;
    assert.notEqual(evaluate(reviewCase).decision, 'ALLOW');

    const deterministicFailure = input();
    deterministicFailure.mandate.max_total_cents = Math.floor(random() * 2499);
    assert.notEqual(evaluate(deterministicFailure).decision, 'ALLOW');
  }
});
