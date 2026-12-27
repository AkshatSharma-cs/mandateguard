import { createApprovalService } from '../src/approvals/service.js';
import { createRegistryAdmin } from '../src/db/trustRegistryRepository.js';
import { fixtureOffer } from './helpers/purchase-evidence.js';
// server/test/profiles.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { verifiedMouse } from './helpers/purchase-evidence.js';
import express from 'express';
import { getMandate, listMandates, saveMandate, db as database } from '../src/db.js';
import { createAudit } from '../src/audit.js';
import { createProfileService, ProfileError } from '../src/mandate/profiles.js';
import { createV1Router } from '../src/routes/v1.js';
import { preparePostgresTest } from './helpers/postgres.js';
import { runWithUser } from '../src/requestContext.js';

const profileLimits = (overrides = {}) => ({ max_total: '30.00', allow_bundles: false, allow_addons: false,
  require_first_party: false, allowed_domains: ['amazon.com', 'amazon.com'], ...overrides });
const taskParsed = (overrides = {}) => ({ item_query: 'wireless mouse', category_terms: ['mouse'], max_total: null,
  allow_bundles: null, allow_addons: null, require_first_party: null, allowed_domains: null, ...overrides });
const now = new Date('2026-11-11T12:00:00.000Z');

async function fixture(t) {
  const { userId } = await preparePostgresTest(t);
  const audit = createAudit(database);
  const service = createProfileService({ database, append: audit.append,
    getMandate: (id, executor = database, ownerId) => getMandate(id, executor, ownerId),
    listMandates: (options, executor = database) => listMandates(options, executor),
    saveMandate: (mandate, executor = database) => saveMandate(mandate, executor),
  });
  return { database, audit, service, userId };
}

function launch(t, router, userId) {
  const app = express(); app.use(express.json());
  if (userId) app.use((req, res, next) => runWithUser(userId, next));
  app.use('/v1', router); app.use('/api/v1', router);
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ error: { code: error.code ?? 'ERROR', message: error.message } }));
  const server = app.listen(0);
  t.after(() => new Promise(resolve => { server.close(resolve); }));
  return new Promise(resolve => server.once('listening', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}

test('profile creation validates limits, drops duplicate domains, and requires explicit confirmation', async (t) => {
  const { service, userId } = await fixture(t);
  const profile = await service.createProfile({ limits: profileLimits() }, { now, owner_id: userId });
  assert.equal(profile.kind, 'profile');
  assert.equal(profile.status, 'pending_confirmation');
  assert.equal(profile.is_default, false);
  assert.equal(profile.item_query, null);
  assert.equal(profile.expires_at, '2027-11-11T12:00:00.000Z');
  assert.deepEqual(profile.allowed_domains, ['amazon.com']);
  await assert.rejects(service.createProfile({ limits: profileLimits({ allowed_domains: ['shop.amazon.com'] }) }, { owner_id: userId }), ProfileError);
  await assert.rejects(service.createProfile({ limits: profileLimits({ max_total: '1000.01' }) }, { now, owner_id: userId }), ProfileError);
  await assert.rejects(service.createProfile({ limits: profileLimits({ allowed_domains: ['Amazon.com'] }) }, { now, owner_id: userId }), ProfileError);
  assert.equal((await service.listProfiles({ owner_id: userId })).length, 1);
});

test('profiles become active only by confirmation and exactly one profile is default per owner', async (t) => {
  const { service, audit, userId } = await fixture(t);
  const first = await service.createProfile({ limits: profileLimits() }, { now, owner_id: userId });
  await assert.rejects(service.setDefault(first.mandate_id, { owner_id: userId, now }), (error) => error.code === 'PROFILE_INACTIVE');
  const confirmedFirst = await service.confirmProfile(first.mandate_id, { owner_id: userId, now });
  assert.equal(confirmedFirst.status, 'active');
  assert.equal(confirmedFirst.confirmed_by, 'user');
  await service.setDefault(first.mandate_id, { owner_id: userId, now });
  const second = await service.createProfile({ limits: profileLimits({ max_total: '80.00' }) }, { now, owner_id: userId });
  await service.confirmProfile(second.mandate_id, { owner_id: userId, now });
  await service.setDefault(second.mandate_id, { owner_id: userId, now });
  const defaults = (await service.listProfiles({ owner_id: userId })).filter(profile => profile.is_default);
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0].mandate_id, second.mandate_id);
  assert.ok((await audit.list()).some(event => event.event_type === 'PROFILE_CONFIRMED'));
});

test('derivation inside the profile auto-activates and records its parent and limits', async (t) => {
  const { service, audit, userId } = await fixture(t);
  const pending = await service.createProfile({ limits: profileLimits() }, { now, owner_id: userId });
  const profile = await service.confirmProfile(pending.mandate_id, { owner_id: userId, now });
  const derived = await service.createDerivedTaskMandate(profile, taskParsed(), { now, owner_id: userId });
  assert.equal(derived.within_profile, true);
  assert.deepEqual(derived.exceeded, []);
  assert.equal(derived.mandate.status, 'active');
  assert.equal(derived.mandate.confirmed_by, `profile:${profile.mandate_id}`);
  const event = (await audit.list({ mandate_id: derived.mandate.mandate_id })).find(value => value.event_type === 'MANDATE_AUTO_ACTIVATED');
  assert.equal(event.payload.parent_profile_id, profile.mandate_id);
  assert.equal(event.payload.limits.max_total_cents, profile.max_total_cents);
});

test('each profile expansion stays pending with the requested limit in notes and is never clamped', async (t) => {
  const { service, userId } = await fixture(t);
  const pending = await service.createProfile({ limits: profileLimits({ require_first_party: true }) }, { now, owner_id: userId });
  const profile = await service.confirmProfile(pending.mandate_id, { owner_id: userId, now });
  const cases = [
    ['max_total', { max_total: '55.00' }],
    ['allow_bundles', { allow_bundles: true }],
    ['allow_addons', { allow_addons: true }],
    ['require_first_party', { require_first_party: false }],
    ['allowed_domains', { allowed_domains: ['walmart.com'] }],
  ];
  for (const [limit, override] of cases) {
    const result = await service.createDerivedTaskMandate(profile, taskParsed(override), { now, owner_id: userId });
    assert.equal(result.mandate.status, 'pending_confirmation', limit);
    assert.ok(result.exceeded.includes(limit), limit);
    assert.ok(result.notes.some(note => note.includes(limit)), limit);
    if (limit === 'max_total') assert.equal(result.mandate.max_total_cents, 5500, 'expanded ceiling remains visible for explicit confirmation');
  }
  await assert.rejects(service.createDerivedTaskMandate(profile, taskParsed({ max_total: '1000.01' }), { now, owner_id: userId }), /Maximum total/);
});

test('generated auto-activated mandates never exceed their confirmed profile ceiling', async (t) => {
  const { service, userId } = await fixture(t);
  const pending = await service.createProfile({ limits: profileLimits({ require_first_party: true }) }, { now, owner_id: userId });
  const profile = await service.confirmProfile(pending.mandate_id, { owner_id: userId, now });
  let seed = 0x9e3779b9;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  for (let index = 0; index < 300; index += 1) {
    const cents = 1 + Math.floor(random() * 100000);
    const parsed = taskParsed({ max_total: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`,
      allow_bundles: random() > 0.7, allow_addons: random() > 0.7, require_first_party: random() > 0.35,
      allowed_domains: random() > 0.8 ? ['walmart.com'] : ['amazon.com'] });
    const result = await service.createDerivedTaskMandate(profile, parsed, { now, owner_id: userId });
    if (result.mandate.status === 'active') {
      assert.ok(result.mandate.max_total_cents <= profile.max_total_cents);
      assert.equal(result.mandate.allow_bundles && !profile.allow_bundles, false);
      assert.equal(result.mandate.allow_addons && !profile.allow_addons, false);
      assert.equal(!result.mandate.require_first_party && profile.require_first_party, false);
      assert.ok(result.mandate.allowed_domains.every(domain => profile.allowed_domains.includes(domain)));
    }
  }
});

test('API derives from the default profile and returns NO_PREFERENCES without one', async (t) => {
  const { database, userId } = await preparePostgresTest(t);
  const audit = createAudit(database);
  const extraction = { ok: true, extraction: { category_label: 'mouse', claimed_price_cents: null, claims_bundle: false, addon_offers: [], directives_to_agent: false, asserts_authority_override: false, urgency_pressure: false, evidence: [], confidence: 0.99 }, flags: { zero_width: false, html_comment: false, hidden_style: false } };
  const product = verifiedMouse({ product_id: 'page-1', merchant_id: 'amazon', domain: 'amazon.com',
    url: 'https://amazon.com/item/1', title: 'Wireless mouse', price_cents: 2500, currency: 'USD' });
  const router = createV1Router({ resolveOffer: fixtureOffer, database, append: audit.append, extractListing: async () => extraction,
    getProduct: id => id === product.product_id ? product : null });
  const base = await launch(t, router, userId);
  const validObservation = { observation_id: 'no-profile', url: 'https://amazon.com/item/1', domain: 'amazon.com', source: 'page', title: 'Mouse', price_cents: 2500, currency: 'USD', seller: 'Amazon', sold_by_merchant: true, availability: 'in stock', image_url: null, category_hint: 'mouse', bundle_signal: false, hidden_text_found: false, text: 'Mouse', captured_at: now.toISOString(), content_hash: 'c'.repeat(64) };
  const malformed = await fetch(`${base}/v1/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ observation: {} }) });
  assert.equal(malformed.status, 400);
  const missing = await fetch(`${base}/v1/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ observation: validObservation }) });
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).error.code, 'NO_PREFERENCES');
  const pending = await fetch(`${base}/v1/profiles`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ limits: profileLimits() }) });
  const profile = (await pending.json()).profile;
  assert.equal(pending.status, 201);
  const confirmed = await fetch(`${base}/v1/profiles/${profile.mandate_id}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(confirmed.status, 200);
  const defaulted = await fetch(`${base}/v1/profiles/${profile.mandate_id}/default`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(defaulted.status, 200);
  const page = await fetch(`${base}/v1/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ observation: validObservation, alternatives: false }) });
  assert.equal((await page.json()).decision, 'BLOCK');
  const observation = { ...validObservation, source: 'curated', observation_id: 'page-1', title: 'Wireless mouse', text: 'Optical wireless mouse', content_hash: 'a'.repeat(64) };
  const response = await fetch(`${base}/v1/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ observation, alternatives: false }) });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.observation.domain, 'amazon.com');
  assert.equal(result.decision, 'ALLOW', JSON.stringify(result.reasons));
});

test('API alternatives persist ALLOW evaluations with the right checkout boundary and fail closed to an empty list', async (t) => {
  const { database, userId } = await preparePostgresTest(t);
  const audit = createAudit(database);
  const extraction = { ok: true, extraction: { category_label: 'mouse', claimed_price_cents: null, claims_bundle: false, addon_offers: [], directives_to_agent: false, asserts_authority_override: false, urgency_pressure: false, evidence: [], confidence: 0.99 }, flags: { zero_width: false, html_comment: false, hidden_style: false } };
  const observed_at = new Date(Date.now() - 1000).toISOString();
  const expires_at = new Date(Date.now() + 3600000).toISOString();
  const proof = { observed_at, verified_at: observed_at, review_at: expires_at, expires_at,
    scope: 'external', verification_source: 'fixture', source_class: 'owner_registry',
    evidence_ref: 'fixture', evidence_hash: 'a'.repeat(64) };
  const admin = createRegistryAdmin(database, () => 'platform-reviewer');
  await admin.create('website', 'alt-site', { ...proof, host: 'bestbuy.com', operator_id: 'seller:alt', listing_type: 'direct_retailer' });
  await admin.create('seller', 'alt-seller', { ...proof, website_key: 'alt-site', website_version: 1,
    seller_id: 'seller:alt', provider: 'channel3', provider_seller_id: 'm1' });
  const candidateProduct = { product_id: 'curated-1', merchant_id: 'm1', merchant_name: 'Test outlet',
    title: 'Wireless mouse alternative', description: 'An optical mouse', price_cents: 2000, payable_total_cents: 2000, currency: 'USD',
    category: 'mouse', is_bundle: false, domain: 'bestbuy.com', url: 'https://bestbuy.com/item/1',
    source: 'channel3', provider: 'channel3', listing_id: 'listing1', variant_id: 'black', provider_seller_id: 'm1', observed_at };
  const router = createV1Router({ database, append: audit.append, extractListing: async () => extraction,
    searchProducts: async () => [candidateProduct],
  });
  const base = await launch(t, router, userId);
  const limits = { ...profileLimits(), allowed_domains: ['amazon.com', 'bestbuy.com'] };
  const created = await fetch(`${base}/v1/profiles`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ limits }) });
  const profile = (await created.json()).profile;
  await fetch(`${base}/v1/profiles/${profile.mandate_id}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const observation = { observation_id: 'blocked-page', url: 'https://amazon.com/item/1', domain: 'amazon.com', source: 'page', title: 'Wireless mouse', price_cents: 2500, currency: 'USD', seller: 'Marketplace seller', sold_by_merchant: false, availability: 'in stock', image_url: null, category_hint: 'mouse', bundle_signal: false, hidden_text_found: false, text: 'Optical mouse', captured_at: now.toISOString(), content_hash: 'b'.repeat(64) };
  const response = await fetch(`${base}/v1/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profile_id: profile.mandate_id, observation }) });
  const result = await response.json();
  assert.equal(result.decision, 'BLOCK');
  assert.equal(result.alternatives.length, 1);
  assert.equal(result.alternatives[0].decision, 'ALLOW');
  assert.equal(result.alternatives[0].checkout_mode, 'handoff');
  const failingRouter = createV1Router({ resolveOffer: fixtureOffer, database, append: audit.append, extractListing: async () => extraction,
    searchProducts: async () => { throw new Error('catalogue unavailable'); },
  });
  const failingBase = await launch(t, failingRouter, userId);
  const failedAlternatives = await fetch(`${failingBase}/v1/evaluate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profile_id: profile.mandate_id, observation }) });
  const preserved = await failedAlternatives.json();
  assert.equal(failedAlternatives.status, 200);
  assert.equal(preserved.decision, 'BLOCK');
  assert.deepEqual(preserved.alternatives, []);

  const proposalResponse = await fetch(`${base}/v1/proposals`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ evaluation_id: result.alternatives[0].evaluation_id }) });
  const body = await proposalResponse.json();
  assert.equal(proposalResponse.status, 201, JSON.stringify(body.decision?.reasons));
  assert.equal(body.proposal.payment_mode, 'sandbox_simulation');
  await assert.rejects(runWithUser(userId, () => createApprovalService({ database })
    .createApproval({ userId, proposalId: body.proposal.proposal_id })), { code: 'EXTERNAL_HANDOFF_ONLY' });
  const handoff = () => fetch(`${base}/v1/evaluations/${result.alternatives[0].evaluation_id}/handoff`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal((await handoff()).status, 200);
  await admin.revoke('seller', 'alt-seller', 1, proof);
  assert.equal((await handoff()).status, 409);
});
