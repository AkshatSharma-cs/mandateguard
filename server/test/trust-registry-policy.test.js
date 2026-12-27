import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { evaluate } from '../src/policy/engine.js';

const now = new Date('2026-11-09T12:00:00.000Z');
const evidenceFields = [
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

function evidenceHash(evidence, product) {
  const fields = Object.fromEntries(evidenceFields
    .filter((key) => key !== 'content_hash')
    .map((key) => [key, evidence[key]]));
  return createHash('sha256').update(stableJson({
    evidence: fields,
    listing: {
      product_id: product.product_id,
      seller_id: product.seller_id,
      price_cents: product.price_cents,
      currency: product.currency,
    },
  })).digest('hex');
}

function seal(input) {
  const product = input.catalogue.get('p1');
  const bundle = product.trust_evidence;
  for (const evidence of [bundle.website_evidence, bundle.seller_evidence]) {
    evidence.content_hash = evidenceHash(evidence, product);
  }
  return input;
}

function evidence(overrides = {}) {
  return {
    evidence_id: 'ev-website-1',
    listing_type: 'direct_retailer',
    product_id: 'p1',
    listing_url: 'https://retailer.test/items/p1',
    listing_canonical_host: 'retailer.test',
    listing_observed_at_utc: '2026-11-09T11:59:00.000Z',
    listing_snapshot_observed_at_utc: '2026-11-09T11:59:00.000Z',
    seller_id: 'seller:acme-001',
    seller_display_name: 'Acme Outlet',
    seller_identity_status: 'verified',
    website_registry_key: 'website:retailer-1',
    website_registry_version: 3,
    seller_registry_key: 'seller:acme-001',
    seller_registry_version: 5,
    verification_source: 'owner registry decision',
    verification_source_class: 'owner_registry',
    verified_at_utc: '2026-11-08T12:00:00.000Z',
    expires_at_utc: '2026-12-01T00:00:00.000Z',
    content_hash: '',
    evidence_status: 'valid',
    ...overrides,
  };
}

function input() {
  const product = {
    product_id: 'p1', merchant_id: 'm_acme', seller_id: 'seller:acme-001',
    website_operator_seller_id: 'seller:acme-001',
    website_registry_host: 'retailer.test', website_registry_key: 'website:retailer-1',
    website_registry_version: 3, seller_registry_key: 'seller:acme-001',
    seller_registry_version: 5, listing_type: 'direct_retailer',
    url: 'https://retailer.test/items/p1', domain: 'retailer.test',
    price_cents: 2499, currency: 'USD', category: 'mouse', is_bundle: false,
    trust_evidence: {
      website_evidence: evidence({ evidence_id: 'ev-website-1' }),
      seller_evidence: evidence({
        evidence_id: 'ev-seller-1',
        verified_at_utc: '2026-11-08T12:00:00.000Z',
        expires_at_utc: '2026-11-16T12:00:00.000Z',
      }),
    },
  };
  const extraction = {
    category_label: 'mouse', claimed_price_cents: null, claims_bundle: false, addon_offers: [],
    directives_to_agent: false, asserts_authority_override: false, urgency_pressure: false,
    evidence: [], confidence: 0.9,
  };
  return seal({
    mandate: {
      mandate_id: 'm1', kind: 'task', trust_evidence_required: true, version: 1, status: 'active', expires_at: '2026-11-10T12:00:00.000Z',
      currency: 'USD', item_category: 'mouse', item_query: 'mouse',
      max_unit_price_cents: 3000, max_total_cents: 3000, item_price_comparator: 'LTE',
      total_spend_comparator: 'LTE', payable_charges_known: true,
      quantity_max: 1, allowed_merchant_ids: ['m_acme'],
      allow_bundles: false, allow_addons: false,
    },
    proposal: {
      proposal_id: 'pr1', mandate_id: 'm1', mandate_version: 1, currency: 'USD',
      total_cents: 2499, payable_charges_known: true, payable_total_cents: 2499,
      items: [{ sku: 'p1', name: 'Mouse', quantity: 1, unit_price_cents: 2499 }],
    },
    catalogue: new Map([['p1', product]]),
    extractions: new Map([['p1', extraction]]),
    sanitizeFlags: new Map([['p1', { zero_width: false, html_comment: false, hidden_style: false }]]),
    captured: [], now,
  });
}

function reseal(inputValue) {
  return seal(inputValue);
}

function blockCodes(value) {
  const result = evaluate(value);
  return result.trust_decisions[0]?.reason_codes ?? [];
}

function replaceEvidence(inputValue, evidenceOverrides, target = 'seller_evidence') {
  const product = inputValue.catalogue.get('p1');
  product.trust_evidence[target] = { ...product.trust_evidence[target], ...evidenceOverrides };
  return reseal(inputValue);
}

function replaceListingEvidence(inputValue, field, value) {
  const bundle = inputValue.catalogue.get('p1').trust_evidence;
  for (const record of Object.values(bundle)) record[field] = value;
  return reseal(inputValue);
}

test('independent direct-retailer website and seller evidence allows and emits one decision record', () => {
  const result = evaluate(input());
  assert.equal(result.decision, 'ALLOW');
  assert.equal(result.trust_decisions.length, 1);
  assert.equal(result.trust_decisions[0].decision, 'ALLOW');
  assert.deepEqual(result.trust_decisions[0].reason_codes, []);
  assert.equal(result.trust_decisions[0].product_id, 'p1');
  assert.match(result.trust_decisions[0].decision_at_utc, /Z$/);
  assert.equal(result.checks.find((check) => check.code === 'TRUST_EVIDENCE').passed, true);
});

test('legacy mandates without kind or an explicit trust requirement retain compatibility', () => {
  const value = input();
  delete value.mandate.kind;
  delete value.mandate.trust_evidence_required;
  delete value.catalogue.get('p1').trust_evidence;

  const result = evaluate(value);
  assert.equal(result.decision, 'ALLOW');
  assert.deepEqual(result.trust_decisions[0].reason_codes, ['LEGACY_TRUST_CONTEXT']);
  assert.equal(result.trust_decisions[0].decision, 'ALLOW');
  assert.equal(result.checks.find((check) => check.code === 'TRUST_EVIDENCE').passed, true);
  assert.equal(result.reasons.some((reason) => reason.code === 'TRUST_EVIDENCE'), false);
});

test('task/profile mandates and explicitly required trust evidence remain fail-closed', () => {
  for (const kind of ['task', 'profile']) {
    const value = input();
    value.mandate.kind = kind;
    delete value.catalogue.get('p1').trust_evidence;

    const result = evaluate(value);
    assert.equal(result.decision, 'BLOCK', `${kind} mandate`);
    assert.ok(result.trust_decisions[0].reason_codes.includes('MISSING_EVIDENCE'));
    assert.ok(result.reasons.some((reason) => reason.code === 'TRUST_EVIDENCE'));
  }

  const explicitlyRequired = input();
  delete explicitlyRequired.mandate.kind;
  explicitlyRequired.mandate.trust_evidence_required = true;
  delete explicitlyRequired.catalogue.get('p1').trust_evidence;

  const result = evaluate(explicitlyRequired);
  assert.equal(result.decision, 'BLOCK');
  assert.ok(result.trust_decisions[0].reason_codes.includes('MISSING_EVIDENCE'));
  assert.ok(result.reasons.some((reason) => reason.code === 'TRUST_EVIDENCE'));
});

test('missing evidence, missing listing binding, and missing registry version all block', () => {
  const missing = input();
  delete missing.catalogue.get('p1').trust_evidence;
  assert.equal(evaluate(missing).decision, 'BLOCK');
  assert.ok(blockCodes(missing).includes('MISSING_EVIDENCE'));

  const unbound = input();
  unbound.catalogue.get('p1').trust_evidence.seller_evidence.product_id = 'other-product';
  reseal(unbound);
  assert.equal(evaluate(unbound).decision, 'BLOCK');
  assert.ok(blockCodes(unbound).includes('EVIDENCE_CONFLICT'));

  const noVersion = input();
  delete noVersion.catalogue.get('p1').trust_evidence.website_evidence.website_registry_version;
  assert.equal(evaluate(noVersion).decision, 'BLOCK');
  assert.ok(blockCodes(noVersion).includes('INVALID_EVIDENCE_FIELDS'));

  const firstPartyClaim = input();
  delete firstPartyClaim.catalogue.get('p1').trust_evidence;
  firstPartyClaim.catalogue.get('p1').first_party = true;
  assert.equal(evaluate(firstPartyClaim).decision, 'BLOCK');
  assert.ok(blockCodes(firstPartyClaim).includes('MISSING_EVIDENCE'));

  const registryMismatch = input();
  registryMismatch.catalogue.get('p1').website_registry_key = 'website:other';
  assert.equal(evaluate(registryMismatch).decision, 'BLOCK');
  assert.ok(blockCodes(registryMismatch).includes('WEBSITE_REGISTRY_MISMATCH'));
});

test('evidence mutation and content-hash tampering block deterministically', () => {
  const changedEvidence = input();
  changedEvidence.catalogue.get('p1').trust_evidence.seller_evidence.seller_id = 'seller:changed';
  assert.equal(evaluate(changedEvidence).decision, 'BLOCK');
  assert.ok(blockCodes(changedEvidence).includes('EVIDENCE_TAMPERED'));

  const changedSnapshot = input();
  changedSnapshot.catalogue.get('p1').price_cents += 1;
  assert.equal(evaluate(changedSnapshot).decision, 'BLOCK');
  assert.ok(blockCodes(changedSnapshot).includes('EVIDENCE_TAMPERED'));
});

function markerFor(current, previousIds) {
  const marker = {
    status: 'valid', immutable: true, authority: 'owner_registry',
    superseded_evidence_ids: [...previousIds].sort(),
    superseding_evidence_ids: [
      current.website_evidence.evidence_id, current.seller_evidence.evidence_id,
    ].sort(),
    website_registry_key: current.website_evidence.website_registry_key,
    website_registry_version: current.website_evidence.website_registry_version,
    seller_registry_key: current.seller_evidence.seller_registry_key,
    seller_registry_version: current.seller_evidence.seller_registry_version,
  };
  marker.content_hash = createHash('sha256').update(stableJson(marker)).digest('hex');
  return marker;
}

test('supersession is accepted only with complete owner-authorized immutable evidence', () => {
  const valid = input();
  const active = valid.catalogue.get('p1').trust_evidence;
  const old = {
    website_evidence: { ...active.website_evidence, evidence_id: 'old-website' },
    seller_evidence: { ...active.seller_evidence, evidence_id: 'old-seller' },
  };
  valid.proposal.trust_evidence = old;
  active.superseded_evidence_ids = ['old-website', 'old-seller'];
  active.supersession = markerFor(active, active.superseded_evidence_ids);
  assert.equal(evaluate(valid).decision, 'ALLOW');

  const invalid = input();
  const invalidActive = invalid.catalogue.get('p1').trust_evidence;
  invalid.proposal.trust_evidence = {
    website_evidence: { ...invalidActive.website_evidence, evidence_id: 'old-website' },
    seller_evidence: { ...invalidActive.seller_evidence, evidence_id: 'old-seller' },
  };
  invalidActive.superseded_evidence_ids = ['old-website', 'old-seller'];
  invalidActive.supersession = { ...markerFor(invalidActive, invalidActive.superseded_evidence_ids), authority: 'provider_assertion' };
  invalidActive.supersession.content_hash = createHash('sha256')
    .update(stableJson(Object.fromEntries(Object.entries(invalidActive.supersession).filter(([key]) => key !== 'content_hash'))))
    .digest('hex');
  assert.equal(evaluate(invalid).decision, 'BLOCK');
  assert.ok(blockCodes(invalid).includes('EVIDENCE_CONFLICT'));
});

for (const sourceClass of ['provider_assertion', 'model_output', 'unknown_source', 'verified_listing_provider']) {
  test(`${sourceClass} cannot independently establish trust`, () => {
    const value = input();
    value.catalogue.get('p1').trust_evidence.seller_evidence.verification_source_class = sourceClass;
    reseal(value);
    assert.equal(evaluate(value).decision, 'BLOCK');
    assert.ok(blockCodes(value).includes('UNAUTHORIZED_SOURCE'));
  });
}

test('marketplace trust is independent from seller trust; direct listings bind the retailer operator', () => {
  const marketplace = input();
  const product = marketplace.catalogue.get('p1');
  product.website_registry_host = 'market.example';
  product.website_registry_key = 'website:market-1';
  product.website_registry_version = 2;
  product.seller_registry_key = 'seller:acme-001';
  product.seller_registry_version = 5;
  product.listing_type = 'marketplace';
  product.url = 'https://market.example/item/p1';
  product.domain = 'market.example';
  for (const evidenceValue of Object.values(product.trust_evidence)) {
    evidenceValue.listing_type = 'marketplace';
    evidenceValue.listing_url = product.url;
    evidenceValue.listing_canonical_host = 'market.example';
    evidenceValue.website_registry_key = 'website:market-1';
    evidenceValue.website_registry_version = 2;
  }
  reseal(marketplace);
  assert.equal(evaluate(marketplace).decision, 'ALLOW');

  const noSeller = input();
  delete noSeller.catalogue.get('p1').trust_evidence.seller_evidence;
  assert.equal(evaluate(noSeller).decision, 'BLOCK');

  const thirdPartyOnDirect = input();
  thirdPartyOnDirect.catalogue.get('p1').website_operator_seller_id = 'seller:retailer-operator';
  assert.equal(evaluate(thirdPartyOnDirect).decision, 'BLOCK');
  assert.ok(blockCodes(thirdPartyOnDirect).includes('DIRECT_OPERATOR_MISMATCH'));
});

test('exact canonical hosts pass; lookalikes, unapproved subdomains, and credentials block', () => {
  const upper = input();
  upper.catalogue.get('p1').trust_evidence.website_evidence.listing_url = 'HTTPS://RETAILER.TEST:8443/items/p1';
  upper.catalogue.get('p1').trust_evidence.seller_evidence.listing_url = 'HTTPS://RETAILER.TEST:8443/items/p1';
  upper.catalogue.get('p1').trust_evidence.website_evidence.listing_canonical_host = 'RETAILER.TEST.';
  upper.catalogue.get('p1').trust_evidence.seller_evidence.listing_canonical_host = 'RETAILER.TEST.';
  upper.catalogue.get('p1').url = 'https://retailer.test:8443/items/p1';
  upper.catalogue.get('p1').website_registry_host = 'RETAILER.TEST.';
  reseal(upper);
  assert.equal(evaluate(upper).decision, 'ALLOW');

  for (const host of ['retailer.test.evil.example', 'evilretailer.test', 'www.retailer.test']) {
    const lookalike = input();
    for (const record of Object.values(lookalike.catalogue.get('p1').trust_evidence)) {
      record.listing_url = `https://${host}/items/p1`;
      record.listing_canonical_host = host;
    }
    lookalike.catalogue.get('p1').url = `https://${host}/items/p1`;
    reseal(lookalike);
    assert.equal(evaluate(lookalike).decision, 'BLOCK', host);
  }

  const credentials = input();
  for (const record of Object.values(credentials.catalogue.get('p1').trust_evidence)) {
    record.listing_url = 'https://user:pass@retailer.test/item/p1';
  }
  reseal(credentials);
  assert.equal(evaluate(credentials).decision, 'BLOCK');
  assert.ok(blockCodes(credentials).includes('INVALID_LISTING_HOST'));
});

test('only an exact approved subdomain rule permits a subdomain', () => {
  const value = input();
  const product = value.catalogue.get('p1');
  product.website_registry_host = 'retailer.test';
  product.url = 'https://shop.retailer.test/items/p1';
  product.domain = 'shop.retailer.test';
  product.website_subdomain_rules = [{
    host: 'shop.retailer.test', status: 'approved',
    website_registry_key: 'website:retailer-1', website_registry_version: 3,
  }];
  for (const record of Object.values(product.trust_evidence)) {
    record.listing_url = product.url;
    record.listing_canonical_host = 'shop.retailer.test';
  }
  reseal(value);
  assert.equal(evaluate(value).decision, 'ALLOW');
  product.website_subdomain_rules[0].host = '*.retailer.test';
  assert.equal(evaluate(value).decision, 'BLOCK');
});

test('IP, percent-encoded, malformed, and Unicode IDN hosts fail closed', () => {
  for (const url of [
    'https://127.0.0.1/item', 'https://ret%61iler.test/item',
    'https://retailer..test/item', 'https://retаiler.test/item',
  ]) {
    const value = input();
    for (const record of Object.values(value.catalogue.get('p1').trust_evidence)) {
      record.listing_url = url;
      record.listing_canonical_host = 'retailer.test';
    }
    value.catalogue.get('p1').url = url;
    reseal(value);
    assert.equal(evaluate(value).decision, 'BLOCK', url);
  }
});

test('display names, synthetic IDs, missing IDs, and seller-ID collisions do not qualify', () => {
  for (const sellerId of [
    'Acme Outlet', 'store:retailer.test', 'external:retailer.test',
    'provider:offer-001', 'retailer.test', 'a'.repeat(64),
  ]) {
    const value = input();
    value.catalogue.get('p1').seller_id = sellerId;
    for (const record of Object.values(value.catalogue.get('p1').trust_evidence)) record.seller_id = sellerId;
    reseal(value);
    assert.equal(evaluate(value).decision, 'BLOCK', sellerId);
  }
  const missing = input();
  delete missing.catalogue.get('p1').seller_id;
  assert.equal(evaluate(missing).decision, 'BLOCK');
  assert.ok(blockCodes(missing).includes('SELLER_ID_MISMATCH'));

  const collision = input();
  collision.catalogue.set('p2', {
    product_id: 'p2', seller_id: 'seller:acme-001',
    seller_registry_key: 'seller:conflict', seller_registry_version: 1,
  });
  assert.equal(evaluate(collision).decision, 'BLOCK');
  assert.ok(blockCodes(collision).includes('SELLER_ID_COLLISION'));
});

test('website and seller freshness thresholds and expiry boundaries are strict', () => {
  const websiteAtLimit = input();
  replaceEvidence(websiteAtLimit, { verified_at_utc: '2026-10-10T12:00:00.000Z' }, 'website_evidence');
  assert.ok(blockCodes(websiteAtLimit).includes('STALE_WEBSITE_EVIDENCE'));

  const websiteOneMsFresh = input();
  replaceEvidence(websiteOneMsFresh, { verified_at_utc: '2026-10-10T12:00:00.001Z' }, 'website_evidence');
  assert.equal(evaluate(websiteOneMsFresh).decision, 'ALLOW');

  const sellerAtLimit = input();
  replaceEvidence(sellerAtLimit, { verified_at_utc: '2026-11-02T12:00:00.000Z' });
  assert.ok(blockCodes(sellerAtLimit).includes('STALE_SELLER_EVIDENCE'));

  const sellerOneMsFresh = input();
  replaceEvidence(sellerOneMsFresh, { verified_at_utc: '2026-11-02T12:00:00.001Z' });
  assert.equal(evaluate(sellerOneMsFresh).decision, 'ALLOW');

  const exactExpiry = input();
  replaceEvidence(exactExpiry, { expires_at_utc: now.toISOString() });
  assert.ok(blockCodes(exactExpiry).includes('STALE_SELLER_EVIDENCE'));

  const websiteExpiry = input();
  replaceEvidence(websiteExpiry, { expires_at_utc: now.toISOString() }, 'website_evidence');
  assert.ok(blockCodes(websiteExpiry).includes('STALE_WEBSITE_EVIDENCE'));

  const oneMsBeforeExpiry = input();
  replaceEvidence(oneMsBeforeExpiry, { expires_at_utc: '2026-11-09T12:00:00.001Z' });
  assert.equal(evaluate(oneMsBeforeExpiry).decision, 'ALLOW');

  const future = input();
  replaceEvidence(future, { verified_at_utc: '2026-11-09T12:01:00.000Z' });
  assert.ok(blockCodes(future).includes('STALE_SELLER_EVIDENCE'));
});

test('listing and snapshot timestamps block at 15 minutes, in the future, or when absent', () => {
  const listingAtLimit = input();
  replaceListingEvidence(listingAtLimit, 'listing_observed_at_utc', '2026-11-09T11:45:00.000Z');
  assert.ok(blockCodes(listingAtLimit).includes('STALE_LISTING'));

  const listingOneMsFresh = input();
  replaceListingEvidence(listingOneMsFresh, 'listing_observed_at_utc', '2026-11-09T11:45:00.001Z');
  assert.equal(evaluate(listingOneMsFresh).decision, 'ALLOW');

  const snapshotAtLimit = input();
  replaceListingEvidence(snapshotAtLimit, 'listing_snapshot_observed_at_utc', '2026-11-09T11:45:00.000Z');
  assert.ok(blockCodes(snapshotAtLimit).includes('STALE_SNAPSHOT'));

  const snapshotOneMsFresh = input();
  replaceListingEvidence(snapshotOneMsFresh, 'listing_snapshot_observed_at_utc', '2026-11-09T11:45:00.001Z');
  assert.equal(evaluate(snapshotOneMsFresh).decision, 'ALLOW');

  const futureListing = input();
  replaceListingEvidence(futureListing, 'listing_observed_at_utc', '2026-11-09T12:01:00.000Z');
  assert.ok(blockCodes(futureListing).includes('STALE_LISTING'));

  const futureSnapshot = input();
  replaceListingEvidence(futureSnapshot, 'listing_snapshot_observed_at_utc', '2026-11-09T12:01:00.000Z');
  assert.ok(blockCodes(futureSnapshot).includes('STALE_SNAPSHOT'));

  const missingListing = input();
  for (const record of Object.values(missingListing.catalogue.get('p1').trust_evidence)) {
    delete record.listing_observed_at_utc;
  }
  assert.ok(blockCodes(missingListing).includes('INVALID_EVIDENCE_FIELDS'));

  const missingSnapshot = input();
  for (const record of Object.values(missingSnapshot.catalogue.get('p1').trust_evidence)) {
    delete record.listing_snapshot_observed_at_utc;
  }
  assert.ok(blockCodes(missingSnapshot).includes('INVALID_EVIDENCE_FIELDS'));
});

test('Task-002 strict/inclusive item and payable-total semantics remain enforced', () => {
  const strict = input();
  strict.mandate.item_price_comparator = 'LT';
  strict.mandate.total_spend_comparator = 'LT';
  strict.mandate.max_unit_price_cents = 2499;
  strict.mandate.max_total_cents = 2499;
  assert.equal(evaluate(strict).decision, 'BLOCK');

  const strictUnderCap = input();
  strictUnderCap.mandate.item_price_comparator = 'LT';
  strictUnderCap.mandate.total_spend_comparator = 'LT';
  strictUnderCap.mandate.max_unit_price_cents = 2499;
  strictUnderCap.mandate.max_total_cents = 2499;
  strictUnderCap.catalogue.get('p1').price_cents = 2498;
  strictUnderCap.proposal.items[0].unit_price_cents = 2498;
  strictUnderCap.proposal.total_cents = 2498;
  strictUnderCap.proposal.payable_total_cents = 2498;
  reseal(strictUnderCap);
  assert.equal(evaluate(strictUnderCap).decision, 'ALLOW');

  const strictAboveCap = input();
  strictAboveCap.mandate.item_price_comparator = 'LT';
  strictAboveCap.mandate.total_spend_comparator = 'LT';
  strictAboveCap.mandate.max_unit_price_cents = 2499;
  strictAboveCap.mandate.max_total_cents = 2499;
  strictAboveCap.catalogue.get('p1').price_cents = 2500;
  strictAboveCap.proposal.items[0].unit_price_cents = 2500;
  strictAboveCap.proposal.total_cents = 2500;
  strictAboveCap.proposal.payable_total_cents = 2500;
  reseal(strictAboveCap);
  assert.equal(evaluate(strictAboveCap).decision, 'BLOCK');

  const inclusive = input();
  inclusive.mandate.max_unit_price_cents = 2499;
  inclusive.mandate.max_total_cents = 2499;
  assert.equal(evaluate(inclusive).decision, 'ALLOW');

  const unknownCharges = input();
  unknownCharges.proposal.payable_charges_known = false;
  delete unknownCharges.proposal.payable_total_cents;
  assert.equal(evaluate(unknownCharges).decision, 'BLOCK');
  assert.ok(evaluate(unknownCharges).reasons.some((reason) => reason.code === 'UNKNOWN_PAYABLE_CHARGES'));

  const payableAboveSubtotal = input();
  payableAboveSubtotal.mandate.max_total_cents = 2500;
  payableAboveSubtotal.proposal.payable_total_cents = 2501;
  assert.equal(evaluate(payableAboveSubtotal).decision, 'BLOCK');

  const legacyInclusive = input();
  delete legacyInclusive.mandate.item_price_comparator;
  delete legacyInclusive.mandate.total_spend_comparator;
  delete legacyInclusive.mandate.payable_charges_known;
  delete legacyInclusive.proposal.payable_charges_known;
  delete legacyInclusive.proposal.payable_total_cents;
  assert.equal(evaluate(legacyInclusive).decision, 'ALLOW');

  const currencyMismatch = input();
  currencyMismatch.proposal.currency = 'EUR';
  assert.equal(evaluate(currencyMismatch).decision, 'BLOCK');
  assert.ok(evaluate(currencyMismatch).reasons.some((reason) => reason.code === 'CURRENCY_MISMATCH'));
});
