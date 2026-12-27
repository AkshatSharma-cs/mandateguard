import test from 'node:test';
import assert from 'node:assert/strict';
import { decimalToCents, normalizeProductEvidence, supportsCents, withProductProvenance } from '../src/llm/productProvenance.js';
import { extractListing, setExtractorDependenciesForTests } from '../src/llm/extractor.js';
import { requestProvider } from '../src/llm/adapters.js';

const at = '2026-01-01T00:00:00.000Z';
const product = { title: ' Desk mouse ', merchant_name: 'Store', url: 'https://store.example/item',
  price_cents: 1299, currency: 'usd', specifications: { connection: 'USB' }, availability: 'in stock', source: 'channel3' };
const extraction = { category_label: 'mouse', claimed_price_cents: 1199, claims_bundle: false, addon_offers: [],
  directives_to_agent: false, asserts_authority_override: false, urgency_pressure: false, evidence: [], confidence: 0.9 };
test('normalization leaves an unavailable observation time unset', () => {
  assert.equal(normalizeProductEvidence(product).fields.price_cents.observed_at, null);
});

test('persisting an observation retains original field lineage without dating unrelated specifications', () => {
  const price = { value: 1299, original: '12.99', status: 'stale', observed_at: at,
    source: product.source, source_url: product.url };
  const listing = { ...product, field_provenance: { fields: { price_cents: price } } };
  const saved = withProductProvenance({ captured_at: '2026-01-02T00:00:00.000Z' }, listing);
  assert.deepEqual(saved.field_provenance.fields.price_cents, price);
  assert.equal(saved.field_provenance.fields.specifications.observed_at, null);
});

test('cached analysis cannot create an observation timestamp', async (t) => {
  let calls = 0;
  t.after(setExtractorDependenciesForTests({ llmJson: async () => { calls++; return extraction; } }));
  await extractListing(product);
  const cached = await extractListing(product);
  assert.equal(calls, 1);
  assert.equal(cached.provenance.fields.price_cents.observed_at, null);
});

test('decimal prices use exact integer cents and reject ambiguous input', () => {
  assert.equal(decimalToCents('12.99'), 1299);
  assert.equal(decimalToCents('0.10'), 10);
  for (const value of ['1,299', '12.999', '-2', '', null, Infinity]) assert.equal(decimalToCents(value), null);
  assert.equal(supportsCents('USD'), true);
  assert.equal(supportsCents('JPY'), false);
  assert.equal(supportsCents('XYZ'), false);
});
test('source, normalized, inferred and conflicting values retain separate lineage', () => {
  const result = normalizeProductEvidence(product, extraction, { observedAt: at, provider: 'groq', model: 'test', mode: 'live' });
  assert.equal(result.fields.title.status, 'normalized');
  assert.equal(result.fields.title.original, ' Desk mouse ');
  assert.equal(result.fields.currency.value, 'USD');
  assert.equal(result.fields.llm_price_cents.status, 'inferred');
  assert.equal(result.fields.llm_price_cents.provider, 'groq');
  assert.equal(result.fields.title.observed_at, at);
  assert.deepEqual(result.conflicts, ['price_cents']);
  assert.equal(result.independently_verified, false);
});
test('missing and invalid fields remain explicit', () => {
  const result = normalizeProductEvidence({ price_cents: -1, currency: '???', url: 'not a URL', specifications: [] }, null, { observedAt: at });
  assert.equal(result.fields.title.status, 'unknown');
  for (const key of ['price_cents', 'currency', 'url', 'specifications']) {
    assert.equal(result.fields[key].status, 'invalid');
    assert.equal(result.fields[key].value, null);
  }
  assert.equal(result.fields.availability.status, 'unknown');
});
test('source originals and persisted observation metadata are preserved', () => {
  const result = withProductProvenance({ captured_at: at }, { ...product, source_fields: { price: { amount: '12.99' }, merchant: null, currency: 'usd', url: product.url } }, { ok: true, extraction });
  assert.deepEqual(result.field_provenance.fields.price_cents.original, { amount: '12.99' });
  assert.equal(result.field_provenance.fields.merchant.status, 'unknown');
});
test('all provider formats produce equivalent normalized extraction', async () => {
  const content = JSON.stringify(extraction);
  const envelopes = { gemini: { candidates: [{ content: { parts: [{ text: content }] } }] },
    anthropic: { content: [{ type: 'text', text: content }] },
    groq: { choices: [{ message: { content } }] }, openai: { choices: [{ message: { content } }] } };
  for (const [name, envelope] of Object.entries(envelopes)) {
    const restore = setExtractorDependenciesForTests({ llmJson: async ({ onSelection }) => {
      onSelection({ provider: name, model: 'test', mode: 'live' });
      return requestProvider(name, { system: '', user: '', model: 'test', apiKey: 'test', temperature: 0 }, async () => ({ ok: true, json: async () => envelope }));
    } });
    try {
      const result = await extractListing({ ...product, description: 'USB mouse' });
      assert.equal(result.ok, true);
      assert.equal(result.provenance.fields.llm_category.value, 'mouse');
      assert.equal(result.provenance.fields.llm_category.provider, name);
    } finally { restore(); }
  }
});
test('malformed and incomplete responses never become successful extractions', async () => {
  for (const response of [null, [], {}, { category_label: 'mouse' }]) {
    const restore = setExtractorDependenciesForTests({ llmJson: async () => response });
    try { assert.equal((await extractListing({ title: 'Mouse', description: '' })).ok, false); }
    finally { restore(); }
  }
});
