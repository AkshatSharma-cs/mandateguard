import { fixtureOffer } from './helpers/purchase-evidence.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';
import { evaluate, evaluatePurchase, purchaseEvidenceFor } from '../src/policy/engine.js';
import { authorizationDeadline, dispatchGuard, withPaymentDeadline } from '../src/payments/attempts.js';
import { runProtected, setAgentRunDependenciesForTests } from '../src/agent/run.js';
import { getAgentRun, setRunDependenciesForTests, startAgentRun } from '../src/agent/streaming.js';
import { createV1Router } from '../src/routes/v1.js';
import { createPaymentsRouter } from '../src/routes/payments.js';
import { createApprovalService } from '../src/approvals/service.js';
import { fingerprint, paymentEvidenceFor, validateMarketplaceSnapshot } from '../src/payments/evidence.js';
import { normalizeProductEvidence } from '../src/llm/productProvenance.js';

const now = new Date('2026-11-09T12:00:00.000Z');

test('marketplace handoff binds source, variant, category and observation time', () => {
  const { product, proposal } = fixture();
  const listing = { ...product, source: 'channel3', variant_id: 'red', listing_id: 'one' };
  const saved = paymentEvidenceFor(listing);
  const handoff = { ...proposal, ...saved.proposal, evidence: saved.evidence };
  assert.deepEqual(validateMarketplaceSnapshot(handoff).trust_evidence, product.trust_evidence);
  for (const field of ['source', 'variant_id', 'category', 'listing_id']) {
    const changed = structuredClone(handoff);
    changed.evidence.marketplace_snapshot.product[field] = 'changed';
    assert.equal(validateMarketplaceSnapshot(changed), null);
  }
});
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
    title: 'Mouse', description: 'A mouse', source: 'curated', first_party: true,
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
      total_spend_comparator: null, payable_charges_known: true,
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


const expiry = new Date('2026-11-09T12:14:00.000Z');

test('the earliest current or saved evidence threshold closes dispatch at equality', async () => {
  const end = +now + 1000;
  const timestamp = (age = 0) => new Date(end - age).toISOString();
  const observationAge = 900_000;
  for (const saved of [true, false]) {
    for (const kind of ['website', 'seller', 'website age', 'seller age', 'field', 'field age', 'observation']) {
      const args = fixture();
      const record = saved ? args.proposal.evidence.purchase_evidence.p1 : args.product;
      const source = { source: record.source, url: record.url, currency: record.currency, price_cents: record.price_cents };
      if (kind.startsWith('field')) {
        record.field_provenance = { fields: { price_cents: {
          value: record.price_cents, source: record.source, source_url: record.url, status: 'observed',
          ...(kind === 'field' ? { observed_at: now.toISOString(), expires_at_utc: timestamp() }
            : { observed_at: timestamp(observationAge) }),
        } } };
      } else if (kind === 'observation') {
        args.proposal.payment_observation = { ...source, domain: record.domain, captured_at: timestamp(observationAge) };
      } else {
        const [type, age] = kind.split(' ');
        const trust = record.trust_evidence[type + '_evidence'];
        if (age) trust.verified_at_utc = timestamp((type === 'website' ? 30 : 7) * 86_400_000);
        else trust.expires_at_utc = timestamp();
        trust.content_hash = evidenceHash(trust, record);
      }
      const decision = await evaluatePurchase(args, withPaymentDeadline(evaluate));
      assert.equal(decision.decision, 'ALLOW', kind + JSON.stringify(decision.reasons));
      const deadline = authorizationDeadline(decision);
      assert.equal(deadline, end, kind);
      let current = end - 1;
      const check = dispatchGuard(() => new Date(current), deadline);
      current++;
      assert.throws(check, { code: 'PAYMENT_AUTHORIZATION_EXPIRED' });
    }
  }
});
const flags = { zero_width: false, html_comment: false, hidden_style: false };
const noop = async () => {};

function fixture() {
  const value = input();
  const product = value.catalogue.get('p1');
  const extraction = value.extractions.get('p1');
  Object.assign(value.proposal, { source: 'protected', merchant_id: product.merchant_id, status: 'ALLOWED',
    checkout_mode: 'gateway', payment_mode: 'store_checkout', created_at: now.toISOString(),
    evidence: { catalogue_hash: fingerprint([product]), purchase_evidence: purchaseEvidenceFor([product]),
      extractions: { p1: extraction }, sanitize_flags: { p1: flags } },
  });
  return { ...value, product, extraction };
}

for (const [name, decisionTime, expected] of [
  ['fresh', now, 'ALLOW'], ['one millisecond before expiry', new Date(+expiry - 1), 'ALLOW'],
  ['exact expiry', expiry, 'BLOCK'], ['one millisecond after expiry', new Date(+expiry + 1), 'BLOCK'],
]) {
  test(name, async () => {
    const value = fixture();
    assert.equal((await evaluatePurchase({ ...value, now: decisionTime })).decision, expected);
  });
}

for (const [name, code, mutate] of [
  ['missing timestamp', 'MISSING_OR_INVALID_TIMESTAMP', (p) => { delete p.trust_evidence.website_evidence.listing_observed_at_utc; }],
  ['malformed timestamp', 'MISSING_OR_INVALID_TIMESTAMP', (p) => { p.trust_evidence.website_evidence.listing_observed_at_utc = 'bad'; }],
  ['future timestamp', 'FUTURE_TIMESTAMP', (p) => { p.trust_evidence.website_evidence.listing_observed_at_utc = expiry.toISOString(); }],
  ['source identity mismatch', 'SOURCE_MISMATCH', (p) => { p.trust_evidence.seller_evidence.listing_url += '/other'; }],
  ['failed refresh', 'REFRESH_UNAVAILABLE', (p) => { p.trust_evidence = null; }],
]) {
  test(name, async () => {
    const value = fixture();
    mutate(value.proposal.evidence.purchase_evidence.p1);
    const result = await evaluatePurchase(value);
    assert.equal(result.decision, 'BLOCK');
    assert.ok(result.reasons.some((reason) => reason.code === code), JSON.stringify(result.reasons));
  });
}

for (const [name, mutate, expected = 'BLOCK'] of [
  ['matching normalized originals', ({ fields }) => {
    fields.price_cents.original = { amount: '24.99' };
    fields.currency.original = ' usd ';
  }, 'ALLOW'],
  ['stale persisted price', ({ fields }) => { fields.price_cents.observed_at = '2026-11-09T11:45:00.000Z'; }],
  ['missing persisted price timestamp', ({ fields }) => { delete fields.price_cents.observed_at; }],
  ['conflicting original price', ({ fields }) => { fields.price_cents.original = { amount: '25.99' }; }],
  ['conflicting original currency', ({ fields }) => { fields.currency.original = 'EUR'; }],
  ['conflicting original listing URL', ({ fields }) => { fields.url.original += '/other'; }],
  ['conflicting material specifications', ({ fields }) => { fields.specifications.value = { connection: 'Bluetooth' }; }],
  ['unavailable current seller', ({ product }) => { product.trust_evidence.seller_evidence.evidence_status = 'unavailable'; }],
  ['expired payment observation', ({ proposal }) => { proposal.payment_observation.captured_at = '2026-11-09T11:45:00.000Z'; }],
  ['conflicting snapshot raw price', ({ snapshot, product }) => {
    snapshot.source_fields = { price: '30.00', currency: 'USD', url: product.url };
  }],
]) {
  test(name, async () => {
    const value = fixture();
    const { product, proposal } = value;
    product.specifications = { connection: 'USB' };
    proposal.evidence.purchase_evidence = structuredClone(purchaseEvidenceFor([product]));
    const observedAt = '2026-11-09T11:59:00.000Z';
    proposal.evidence.field_provenance = normalizeProductEvidence(product, null, { observedAt });
    proposal.payment_observation = { url: product.url, domain: product.domain, source: product.source,
      price_cents: product.price_cents, currency: product.currency, captured_at: observedAt };
    mutate({ product, proposal, fields: proposal.evidence.field_provenance.fields,
      snapshot: proposal.evidence.purchase_evidence.p1 });
    assert.equal((await evaluatePurchase(value)).decision, expected);
  });
}

test('conflicting price evidence blocks purchase eligibility', async () => {
  const value = fixture();
  value.extractions.set('p1', { ...value.extraction, claimed_price_cents: 1999 });
  const result = await evaluatePurchase(value);
  assert.equal(result.decision, 'BLOCK');
  assert.ok(result.reasons.some(({ code }) => code === 'CONFLICTING_EVIDENCE'));
});

test('streaming and non-streaming agree on fresh and expired evidence', async (t) => {
  const { product, mandate, extraction } = fixture();
  let instant = now;
  const deps = { extractListing: async () => ({ ok: true, extraction, flags }),
    listCapturedSkus: async () => [], saveEvaluation: noop, saveProposal: noop, append: noop };
  t.after(setAgentRunDependenciesForTests({ resolveOffer: fixtureOffer, ...deps, getProducts: () => [product] }));
  t.after(setRunDependenciesForTests({ resolveOffer: fixtureOffer, ...deps, getMandate: async () => mandate, searchProducts: async () => [product],
    naiveChooseWithStatus: async () => ({ ok: false }), clock: () => instant }));
  for (const expected of ['ALLOW', 'BLOCK']) {
    const runId = await startAgentRun(mandate.mandate_id);
    const ordinary = await runProtected({ mandate, now: instant });
    await t.waitFor(() => assert.notEqual(getAgentRun(runId).status, 'running'));
    assert.equal(ordinary.candidates[0].decision, expected);
    assert.equal(getAgentRun(runId).candidates?.[0]?.decision, expected, JSON.stringify(getAgentRun(runId)));
    instant = expiry;
  }
});

async function localPost(t, router) {
  const app = express();
  app.use(express.json(), router);
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
}

test('V1 rejects browser-only evidence, accepts server evidence and rejects expired proposal revalidation', async (t) => {
  const { product, mandate, extraction } = fixture();
  let instant = now;
  const evaluations = new Map();
  const post = await localPost(t, createV1Router({ resolveOffer: fixtureOffer,
    clock: () => instant, getProduct: () => product, getMandate: async () => mandate, listCapturedSkus: async () => [],
    extractListing: async () => ({ ok: true, extraction, flags }), database: { transaction: async (fn) => fn({}) },
    saveEvaluation: async (evaluation) => evaluations.set(evaluation.evaluation_id, evaluation),
    getEvaluation: async (id) => evaluations.get(id), getProposal: async () => null, saveProposal: noop, append: noop,
  }));
  const observation = { observation_id: product.product_id, url: product.url, domain: product.domain,
    title: product.title, price_cents: product.price_cents, currency: product.currency, seller: 'Acme',
    sold_by_merchant: true, availability: 'available', image_url: null, category_hint: product.category,
    bundle_signal: false, hidden_text_found: false, text: product.description, captured_at: now.toISOString(),
    content_hash: 'a'.repeat(64) };
  const request = (source) => post('/evaluate', { mandate_id: mandate.mandate_id, alternatives: false, observation: { ...observation, source } });
  const browser = await request('page');
  assert.equal(browser.body.decision, 'BLOCK', JSON.stringify(browser));
  const fresh = await request('curated');
  assert.equal(fresh.body.decision, 'ALLOW', JSON.stringify(fresh));
  product.category = 'keyboard';
  const keyboard = await request('curated');
  product.category = 'mouse';
  assert.equal(keyboard.body.decision, 'BLOCK', 'extractor mouse label must not authorize a keyboard');
  const available = await post(`/evaluations/${fresh.body.evaluation_id}/proposal`, {});
  assert.equal(available.status, 200, JSON.stringify(available));
  const saved = evaluations.get(fresh.body.evaluation_id);
  const payment = saved.proposal.payment_observation;
  const originalTime = payment.captured_at;
  payment.captured_at = '2026-11-09T11:45:00.000Z';
  const stalePayment = await post('/proposals', { evaluation_id: fresh.body.evaluation_id });
  assert.equal(stalePayment.body.error.code, 'POLICY_REJECTED');
  payment.captured_at = originalTime;
  instant = expiry;
  assert.equal((await request('curated')).body.decision, 'BLOCK');
  const creation = await post('/proposals', { evaluation_id: fresh.body.evaluation_id });
  assert.equal(creation.status, 409, JSON.stringify(creation));
  const selection = await post(`/evaluations/${fresh.body.evaluation_id}/proposal`, {});
  assert.equal(selection.status, 409, JSON.stringify(selection));
});

test('approval and approval-backed checkout revalidate original evidence', async () => {
  const { product, proposal, mandate } = fixture();
  let instant = expiry;
  let row;
  const storage = { query: async (sql, params) => {
    if (sql.includes('INSERT INTO purchase_approvals')) {
      const [approval_id, proposal_id, owner_id, mandate_id, mandate_version, proposal_version, evaluation_id,
        snapshot, snapshot_sha256, snapshot_hmac, hmac_key_id, , approved_at, expires_at] = params;
      row = { approval_id, proposal_id, owner_id, mandate_id, mandate_version, proposal_version, evaluation_id,
        snapshot, snapshot_sha256, snapshot_hmac, hmac_key_id, approved_at, expires_at, state_status: 'ACTIVE' };
    }
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  } };
  const service = createApprovalService({ resolveOffer: fixtureOffer, database: { ...storage, transaction: async (fn) => fn(storage) },
    append: noop, clock: () => instant, env: { APPROVAL_HMAC_SECRET: 'ab'.repeat(32) },
    catalogueProducts: () => new Map([['p1', product]]), getMandateFn: async () => mandate,
    getProposalFn: async () => proposal, getEvaluationFn: async () => null, listCapturedSkusFn: async () => [],
  });
  const params = { userId: 'buyer', proposalId: proposal.proposal_id };
  const stale = (error) => error.code === 'POLICY_REJECTED' &&
    error.details.decision.reasons.some(({ code }) => code === 'STALE_EVIDENCE');
  await assert.rejects(service.createApproval(params), stale);
  assert.equal(row, undefined);
  instant = now;
  const approval = await service.createApproval(params);
  assert.ok((await service.revalidateApproval({ ...params, approvalId: approval.approval_id })).policyDecision);
  instant = expiry;
  await assert.rejects(service.revalidateApproval({ ...params, approvalId: approval.approval_id }), stale);
});

test('alternate checkout and capture reject expiry while completed capture reconciles', async (t) => {
  const { product, proposal, mandate } = fixture();
  let instant = expiry;
  let stored = proposal;
  let creates = 0;
  let captures = 0;
  let orderStatus = 'APPROVED';
  const post = await localPost(t, createPaymentsRouter({ resolveOffer: fixtureOffer,
    requireApproval: false, clock: () => instant, catalogueProducts: () => new Map([['p1', product]]),
    storage: { getProposal: async () => stored, getMandate: async () => mandate, listCapturedSkus: async () => [],
      reserveCapture: async () => stored.status === 'ORDER_CREATED',
      saveProposal: async (value) => { stored = value; } },
    append: noop,
    paypal: { createOrder: async () => { creates++; return { id: 'order1' }; },
      captureOrder: async () => { captures++; orderStatus = 'COMPLETED'; },
      getOrder: async () => ({ id: 'order1', status: orderStatus, purchase_units: [{
        invoice_id: 'pr1', custom_id: 'pr1', amount: { value: '24.99', currency_code: 'USD' },
        items: [{ sku: 'p1', quantity: '1', unit_amount: { currency_code: 'USD', value: '24.99' } }],
        payments: { captures: [{ id: 'capture1' }] },
      }] }),
    },
  }));
  assert.equal((await post('/proposals/pr1/checkout', {})).status, 409);
  assert.equal(creates, 0);
  instant = now;
  assert.equal((await post('/proposals/pr1/checkout', {})).status, 201);
  assert.equal(creates, 1);
  instant = expiry;
  const stale = await post('/proposals/pr1/capture', { order_id: 'order1' });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.body.checks.filter(({ passed }) => !passed).map(({ id }) => id), ['V11']);
  stored = { ...stored, status: 'CAPTURE_PENDING' };
  orderStatus = 'COMPLETED';
  const recovered = await post('/proposals/pr1/capture', { order_id: 'order1' });
  assert.equal(recovered.body.status, 'CAPTURED');
  assert.equal(recovered.body.capture.id, 'capture1');
  assert.equal(captures, 0);
  stored = { ...stored, status: 'ORDER_CREATED' };
  instant = now;
  orderStatus = 'APPROVED';
  const captured = await post('/proposals/pr1/capture', { order_id: 'order1' });
  assert.equal(captured.body.status, 'CAPTURED', JSON.stringify(captured));
  assert.equal(captures, 1);
});

test('unsent checkout recovery only invalidates an owned reservation and retains uncertain outcomes', async () => {
  const { proposal } = fixture();
  const events = [];
  const writes = [];
  let owned = false;
  const tx = { query: async (sql, params) => {
    if (sql.includes('FOR UPDATE')) {
      assert.deepEqual(params, ['attempt', 'buyer', 'approval', proposal.proposal_id, 'key']);
      return { rowCount: owned ? 1 : 0 };
    }
    writes.push({ sql, params });
    return { rowCount: 1 };
  } };
  const service = createApprovalService({ resolveOffer: fixtureOffer, database: { transaction: async fn => fn(tx) },
    clock: () => expiry, append: async event => events.push(event) });
  const failure = { approvalId: 'approval', userId: 'buyer', idempotencyId: 'attempt',
    proposal, unsentKey: 'key', errorCode: 'PAYMENT_AUTHORIZATION_EXPIRED', errorMessage: 'Expired' };
  await service.recordConsumptionFailure(failure);
  assert.equal(writes.length, 0);
  assert.equal(events[0].payload.reservation_changed, true);
  owned = true;
  await service.recordConsumptionFailure(failure);
  assert.equal(writes.length, 2);
  assert.match(writes[0].sql, /status='FAILED'/);
  assert.equal(writes[0].params.at(-1), 409);
  assert.match(writes[1].sql, /status='INVALIDATED'/);
  assert.equal(events[1].payload.provider_request_sent, false);
  await service.recordConsumptionFailure({ ...failure, ambiguous: true, errorCode: 'TIMEOUT' });
  assert.equal(writes.length, 3);
  assert.doesNotMatch(writes[2].sql, /SET status|approval_states/);
  assert.equal(events[2].payload.ambiguous, true);
});

for (const stage of ['alternate preparation', 'approval reservation', 'approval token', 'capture audit', 'capture reservation',
  'capture persistence', 'pending retry', 'order token', 'capture token', 'fresh order token', 'fresh capture token',
  'fresh empty capture token', 'fresh interrupted capture token', 'fresh unresolved capture token']) {
  test(`payment dispatch at exact expiry during ${stage}`, async (t) => {
    const { product, proposal, mandate } = fixture();
    const capture = stage.includes('capture') || stage === 'pending retry';
    const backed = stage.startsWith('approval');
    const fresh = stage.startsWith('fresh');
    let instant = new Date(+expiry - 1);
    let stored = capture ? { ...proposal, status: stage === 'pending retry' ? 'CAPTURE_PENDING' : 'ORDER_CREATED',
      paypal_order_id: 'order1' } : proposal;
    let writes = 0;
    let tokens = 0;
    let failure;
    const events = [];
    const approvalId = '001e87bc-bca1-4cb1-8746-e2581e86de14';
    const approvalService = {
      revalidateApproval: async () => ({ proposal, mandate, approval: { expires_at: mandate.expires_at } }),
      reserveConsumptionAndIdempotency: async () => {
        if (stage === 'approval reservation') instant = expiry;
        return { replayed: false, idempotency: { idempotency_id: 'owned' } };
      },
      recordConsumptionFailure: async (args) => { failure = args; },
      finalizeConsumptionSuccess: noop,
    };
    const order = { id: 'order1', purchase_units: [{ invoice_id: 'pr1', custom_id: 'pr1',
      amount: { value: '24.99', currency_code: 'USD' },
      items: [{ sku: 'p1', quantity: '1', unit_amount: { currency_code: 'USD', value: '24.99' } }],
      payments: { captures: [{ id: 'capture1' }] } }] };
    const paypal = {
      getOrder: async () => ({ ...order, status: writes && !stage.includes('unresolved') ? 'COMPLETED' : 'APPROVED' }),
      createOrder: async () => { writes++; return order; },
      captureOrder: async () => { writes++; },
    };
    if (stage.endsWith('token')) {
      const client = await import(`../src/paypal/client.js?case=${encodeURIComponent(stage)}`);
      paypal.createOrder = client.createOrder;
      paypal.captureOrder = client.captureOrder;
      const localFetch = globalThis.fetch;
      for (const [key, value] of Object.entries({ PAYPAL_SANDBOX_ENABLED: 'true', PAYPAL_BASE_URL: 'https://api-m.sandbox.paypal.com',
        PAYPAL_CLIENT_ID: 'offline', PAYPAL_CLIENT_SECRET: 'offline' })) {
        const old = process.env[key];
        process.env[key] = value;
        t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
      }
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (String(url).startsWith('http://127.0.0.1:')) return localFetch(url, options);
        if (String(url).endsWith('/v1/oauth2/token')) {
          tokens++;
          if (!fresh) instant = expiry;
          return Response.json({ access_token: 'offline', expires_in: 3600 });
        }
        assert.equal(options.method, 'POST');
        assert.equal(options.redirect, 'error');
        writes++;
        if (stage.includes('empty') || stage.includes('unresolved')) return new Response(null, { status: 201 });
        if (stage.includes('interrupted')) return { ok: true, text: async () => { throw new Error('interrupted'); } };
        return Response.json({ ...order, status: capture ? 'COMPLETED' : 'CREATED' });
      });
    }
    const router = createPaymentsRouter({ resolveOffer: fixtureOffer,
      paypal, requireApproval: backed, approvalService: backed ? approvalService : undefined,
      catalogueProducts: () => new Map([['p1', product]]), clock: () => instant,
      append: async (event) => {
        events.push(event.event_type);
        if (stage === 'capture audit' || stage === 'pending retry') instant = expiry;
      },
      storage: { getProposal: async () => stored, getMandate: async () => mandate,
        listCapturedSkus: async () => { if (stage === 'alternate preparation') instant = expiry; return []; },
        reserveCapture: async () => { if (stage === 'capture reservation') instant = expiry; return true; },
        saveProposal: async (value) => { stored = value; if (stage === 'capture persistence') instant = expiry; } },
    });
    const app = express.Router();
    app.use((req, _res, next) => { req.auth = { user_id: 'buyer' }; next(); }, router);
    const post = await localPost(t, app);
    const response = await post('/proposals/pr1/' + (capture ? 'capture' : 'checkout'),
      capture ? { order_id: 'order1' } : backed ? { approval_id: approvalId } : {});
    assert.equal(writes, fresh ? 1 : 0);
    if (stage.endsWith('token')) assert.equal(tokens, 1);
    if (stage.includes('unresolved')) {
      assert.equal(response.status, 409);
      assert.equal(response.body.error.code, 'CAPTURE_NOT_CONFIRMED');
      assert.equal(stored.status, 'CAPTURE_PENDING');
      assert.ok(!events.includes('PAYMENT_CAPTURED'));
      return;
    }
    assert.equal(response.status, fresh ? (capture ? 200 : 201) : 409, JSON.stringify(response));
    if (fresh) return;
    assert.equal(response.body.error.code, 'PAYMENT_AUTHORIZATION_EXPIRED');
    assert.ok(!events.includes('PAYMENT_CAPTURED'));
    if (backed) {
      assert.equal(failure.idempotencyId, 'owned');
      assert.equal(failure.unsentKey, 'approval:' + approvalId);
      assert.equal(failure.ambiguous, false);
      assert.equal(failure.errorCode, 'PAYMENT_AUTHORIZATION_EXPIRED');
    } else {
      assert.ok(events.includes('PAYMENT_AUTHORIZATION_REJECTED'));
    }
    if (capture && stage !== 'capture audit') assert.equal(stored.status, 'CAPTURE_PENDING');
  });
}

for (const field of ['seller_registry_key', 'website_registry_key', 'seller_registry_version', 'website_registry_version']) {
  test('V1 blocks independently sealed registry drift: ' + field, async t => {
    const value = fixture();
    const { product, proposal, mandate } = value;
    const saved = structuredClone(proposal);
    const post = await localPost(t, createV1Router({ resolveOffer: fixtureOffer,
      clock: () => now, getProduct: () => product, getMandate: async () => mandate,
      getEvaluation: async () => null, getProposal: async () => saved, listCapturedSkus: async () => [],
    }));
    const select = () => post('/evaluations/pr1/proposal', {});
    assert.equal((await select()).status, 200);
    product[field] = field.endsWith('_key') ? product[field] + '-replacement' : product[field] + 1;
    for (const record of Object.values(product.trust_evidence)) record[field] = product[field];
    seal(value);
    assert.equal((await evaluatePurchase(value, undefined, purchaseEvidenceFor([product]))).decision, 'ALLOW');
    const result = await select();
    assert.equal(result.status, 409, JSON.stringify({ status: result.status, proposal: result.body.proposal?.status }));
    assert.equal(result.body.error.code, 'POLICY_REJECTED');
    assert.deepEqual(saved, proposal);
  });
}

for (const [scenario, outcome] of [
  ['OAuth timeout', 'unsent'], ['empty', 'ambiguous'], ['interrupted', 'ambiguous'],
  ['malformed', 'ambiguous'], ['incomplete', 'ambiguous'], ['transport', 'ambiguous'],
  ['server error', 'ambiguous'], ['unstructured rejection', 'ambiguous'],
  ['duplicate invoice', 'ambiguous'], ['unsupported currency', 'rejected'],
  ['rejection', 'rejected'], ['confirmed', 'success'],
]) {
  test('approval checkout outcome: ' + scenario, async t => {
    const { product, proposal, mandate } = fixture();
    const client = await import('../src/paypal/client.js?offline=' + encodeURIComponent(scenario));
    for (const [key, value] of Object.entries({ PAYPAL_SANDBOX_ENABLED: 'true', PAYPAL_BASE_URL: 'https://api-m.sandbox.paypal.com',
      PAYPAL_CLIENT_ID: 'offline', PAYPAL_CLIENT_SECRET: 'offline' })) {
      const old = process.env[key];
      process.env[key] = value;
      t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    }
    const localFetch = globalThis.fetch;
    let posts = 0;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (String(url).startsWith('http://127.0.0.1:')) return localFetch(url, options);
      if (String(url).endsWith('/v1/oauth2/token')) {
        if (scenario === 'OAuth timeout') throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
        return Response.json({ access_token: 'offline', expires_in: 3600 });
      }
      posts++;
      assert.equal(options.method, 'POST');
      switch (scenario) {
        case 'empty': return new Response(null, { status: 201 });
        case 'interrupted': return { ok: true, status: 201, text: async () => { throw new Error('read interrupted'); } };
        case 'malformed': return new Response('{');
        case 'incomplete': return Response.json({ id: 'order1' });
        case 'transport': throw new Error('connection lost');
        case 'server error': return new Response(null, { status: 503 });
        case 'unstructured rejection': return new Response(null, { status: 422 });
        case 'duplicate invoice':
        case 'unsupported currency':
          return Response.json({ name: 'UNPROCESSABLE_ENTITY', message: 'Cannot process order',
            details: [{ issue: scenario === 'duplicate invoice' ? 'DUPLICATE_INVOICE_ID' : 'UNSUPPORTED_PAYEE_CURRENCY' }] },
          { status: 422 });
        case 'rejection': return Response.json({ name: 'INVALID_REQUEST', message: 'Invalid request' }, { status: 400 });
        default: return Response.json({ id: 'order1', status: 'CREATED' }, { status: 201 });
      }
    });
    const approvalId = '001e87bc-bca1-4cb1-8746-e2581e86de14';
    let failure, success;
    const router = express.Router();
    router.use((req, _res, next) => { req.auth = { user_id: 'buyer' }; next(); });
    router.use(createPaymentsRouter({ resolveOffer: fixtureOffer,
      paypal: client, requireApproval: true, clock: () => now, append: noop,
      storage: { getProposal: async () => proposal, listCapturedSkus: async () => [] },
      catalogueProducts: () => new Map([['p1', product]]),
      approvalService: {
        revalidateApproval: async () => ({ proposal, mandate, approval: { expires_at: mandate.expires_at } }),
        reserveConsumptionAndIdempotency: async () => ({ idempotency: { idempotency_id: 'owned' } }),
        recordConsumptionFailure: async args => { failure = args; },
        finalizeConsumptionSuccess: async args => { success = args; },
      },
    }));
    const post = await localPost(t, router);
    const response = await post('/proposals/pr1/checkout', { approval_id: approvalId });
    assert.equal(posts, outcome === 'unsent' ? 0 : 1);
    if (outcome === 'success') {
      assert.equal(response.status, 201);
      assert.equal(success.orderId, 'order1');
      assert.equal(failure, undefined);
      return;
    }
    assert.equal(success, undefined, 'Unexpected success');
    assert.equal(failure.ambiguous, outcome === 'ambiguous');
    assert.equal(failure.idempotencyKey, 'approval:' + approvalId);
    assert.equal(failure.unsentKey, outcome === 'unsent' ? failure.idempotencyKey : undefined);
  });
}

for (const ambiguous of [false, true]) {
  test('generic failure checks transactional ownership, ambiguous=' + ambiguous, async () => {
    const { proposal } = fixture();
    const writes = [];
    let locks = 0;
    const tx = { query: async (sql, params) => {
      if (sql.includes('FOR UPDATE')) {
        locks++;
        assert.match(sql, /FOR UPDATE OF i, s/);
        assert.deepEqual(params, ['attempt', 'buyer', 'approval', proposal.proposal_id, 'key']);
        return { rowCount: locks === 1 ? 0 : 1 };
      }
      writes.push(sql);
      return { rowCount: 1 };
    } };
    const service = createApprovalService({ resolveOffer: fixtureOffer, database: { transaction: async fn => fn(tx) }, append: noop });
    const failure = { approvalId: 'approval', userId: 'buyer', idempotencyId: 'attempt',
      proposal, idempotencyKey: 'key', ambiguous, errorCode: 'PAYPAL_ERROR', errorMessage: 'Failed' };
    await service.recordConsumptionFailure(failure);
    assert.equal(writes.length, 0);
    assert.equal(locks, 1);
    await service.recordConsumptionFailure(failure);
    assert.equal(locks, 2);
    assert.equal(writes.length, ambiguous ? 1 : 2);
    if (ambiguous) assert.doesNotMatch(writes[0], /SET status/);
    else assert.match(writes[1], /status='INVALIDATED'/);
  });
}

const invalidRegistryKeys = [
  ['missing', undefined], ['empty', ''], ['whitespace', ' \t\u00a0'], ['number', 42], ['null', null],
];

for (const field of ['website_registry_key', 'seller_registry_key']) {
  for (const [label, key] of invalidRegistryKeys) {
    test('matching invalid registry keys block V1, approval and checkout: ' + field + ' ' + label, async t => {
      const value = fixture();
      const { product, proposal, mandate, catalogue } = value;
      for (const record of [product, ...Object.values(product.trust_evidence)]) {
        if (key === undefined) delete record[field];
        else record[field] = key;
      }
      seal(value);
      proposal.evidence.purchase_evidence = purchaseEvidenceFor([product]);
      proposal.evidence.catalogue_hash = fingerprint([product]);
      const getProposal = async () => proposal;
      const getMandate = async () => mandate;
      const listCapturedSkus = async () => [];
      const clock = () => now;
      const catalogueProducts = () => catalogue;
      const select = await localPost(t, createV1Router({ resolveOffer: fixtureOffer,
        clock, getProduct: () => product, getMandate, getProposal, getEvaluation: async () => null, listCapturedSkus,
      }));
      const selection = await select('/evaluations/pr1/proposal', {});
      const tx = { query: async () => ({ rows: [], rowCount: 0 }) };
      const service = createApprovalService({ resolveOffer: fixtureOffer,
        database: { transaction: async fn => fn(tx) }, clock, append: noop, catalogueProducts,
        env: { APPROVAL_HMAC_SECRET: 'ab'.repeat(32) }, getProposalFn: getProposal, getMandateFn: getMandate,
        getEvaluationFn: async () => null, listCapturedSkusFn: listCapturedSkus,
      });
      const approval = await service.createApproval({ userId: 'buyer', proposalId: proposal.proposal_id })
        .then(() => 'APPROVED', error => error.code);
      let posts = 0;
      const checkout = await localPost(t, createPaymentsRouter({ resolveOffer: fixtureOffer,
        requireApproval: false, clock, catalogueProducts, append: noop,
        storage: { getProposal, getMandate, listCapturedSkus, saveProposal: noop },
        paypal: { createOrder: async () => { posts++; return { id: 'order1' }; } },
      }));
      const result = await checkout('/proposals/pr1/checkout', {});
      assert.deepEqual([selection.status, selection.body.error?.code, approval, result.status, result.body.error?.code, posts],
        [409, 'POLICY_REJECTED', 'POLICY_REJECTED', 409, 'POLICY_REJECTED', 0]);
    });
  }

  test('registry comparisons preserve surrounding whitespace: ' + field, async () => {
    const value = fixture();
    const { product } = value;
    const changed = ' ' + product[field];
    for (const record of [product, ...Object.values(product.trust_evidence)]) record[field] = changed;
    seal(value);
    assert.equal((await evaluatePurchase(value)).decision, 'BLOCK');
  });
}

test('a standing profile never treats multiple line items as a single primary category', async () => {
  const value = fixture();
  Object.assign(value.mandate, { kind: 'profile', item_query: null, item_category: null });
  assert.equal((await evaluatePurchase(value)).decision, 'ALLOW');
  value.proposal.items.push({ ...value.proposal.items[0] });
  const denied = await evaluatePurchase(value);
  assert.equal(denied.decision, 'BLOCK');
  assert.ok(denied.reasons.some(reason => reason.code === 'ADDON_NOT_ALLOWED'));
});

test('external checkout and capture never reach the payment adapter', async t => {
  const { proposal } = fixture();
  proposal.checkout_mode = 'handoff';
  const calls = [];
  const post = await localPost(t, createPaymentsRouter({ storage: { getProposal: () => proposal },
    paypal: { createOrder: () => calls.push('order'), getOrder: () => calls.push('read'),
      captureOrder: () => calls.push('capture') }, requireApproval: false }));
  assert.equal((await post('/proposals/pr1/checkout', {})).body.error.code, 'EXTERNAL_HANDOFF_ONLY');
  Object.assign(proposal, { status: 'ORDER_CREATED', paypal_order_id: 'order' });
  assert.equal((await post('/proposals/pr1/capture', { order_id: 'order' })).body.error.code, 'EXTERNAL_HANDOFF_ONLY');
  assert.deepEqual(calls, []);
});
