import test from 'node:test';
import assert from 'node:assert/strict';
import { PRODUCT_EVIDENCE_STATUSES } from '../src/llm/productProvenance.js';
import { checkPreApprovalEvidence, evaluateEvidenceFreshness } from '../src/catalogue/evidenceFreshness.js';

const decisionAt = '2026-12-24T12:00:00.000Z';
const sourceRecord = { source: 'store', source_url: 'https://store.example', domain: 'store.example' };
const baseFields = {
  price_cents: { value: 1299, status: 'observed', source: 'store', source_url: 'https://store.example/item', observed_at: decisionAt },
  currency: { value: 'USD', status: 'normalized', source: 'store', source_url: 'https://store.example/item', observed_at: decisionAt },
  category: { value: 'mouse', status: 'observed', source: 'store', source_url: 'https://store.example/item', observed_at: decisionAt },
  specifications: { value: { connection: 'USB' }, status: 'observed', source: 'store', source_url: 'https://store.example/item', observed_at: decisionAt },
  seller_name: { value: 'Store', status: 'observed', source: 'store', source_url: 'https://store.example/item', observed_at: decisionAt },
  website_domain: { value: 'store.example', status: 'observed', source: 'store', source_url: 'https://store.example', observed_at: decisionAt },
  listing_url: { value: 'https://store.example/item', status: 'observed', source: 'store', source_url: 'https://store.example/item', observed_at: decisionAt },
};

function refresh(fields = baseFields, record = sourceRecord) {
  return { status: 'success', fields, sourceRecord: record };
}

test('evidence status vocabulary retains lineage and adds explicit stale/source mismatch states', () => {
  assert.deepEqual(PRODUCT_EVIDENCE_STATUSES, [
    'observed', 'normalized', 'inferred', 'unknown', 'invalid', 'stale', 'source_mismatch', 'conflicting',
  ]);
});

test('fresh refreshed material evidence is ready for pre-approval only', () => {
  const result = checkPreApprovalEvidence({ fields: baseFields, sourceRecord, decisionAt, refreshResult: refresh() });
  assert.equal(result.decision, 'READY');
  assert.equal(result.evidence.freshness_status, 'fresh');
  assert.deepEqual(result.reason_codes, []);
});

test('a failed refresh overrides an otherwise fresh source snapshot', () => {
  const args = { sourceRecord, decisionAt, sourceSnapshot: { fields: baseFields } };
  const current = checkPreApprovalEvidence(args);
  assert.equal(current.decision, 'READY');
  assert.equal(current.evidence.refreshed, false);
  const failed = checkPreApprovalEvidence({ ...args, refreshResult: { status: 'failed' } });
  assert.equal(failed.decision, 'BLOCK');
  assert.ok(failed.reason_codes.includes('REFRESH_UNAVAILABLE'));
});

test('website, seller, and listing expiry thresholds are stale at the exact boundary', () => {
  const cases = [
    ['website_domain', '2026-11-24T12:00:00.000Z'],
    ['seller_name', '2026-12-17T12:00:00.000Z'],
    ['price_cents', '2026-12-24T11:45:00.000Z'],
  ];
  for (const [name, observed_at] of cases) {
    const fields = { [name]: { ...baseFields[name], observed_at } };
    const result = evaluateEvidenceFreshness({ fields, sourceRecord, decisionAt, refreshResult: refresh(fields) });
    assert.equal(result.fields[name].status, 'stale', name);
    assert.equal(result.freshness_status, 'stale', name);
    assert.ok(result.reason_codes.includes('STALE_EVIDENCE'), name);
  }
});

test('one millisecond before each maximum age remains fresh', () => {
  const cases = [
    ['website_domain', '2026-11-24T12:00:00.001Z'],
    ['seller_name', '2026-12-17T12:00:00.001Z'],
    ['price_cents', '2026-12-24T11:45:00.001Z'],
  ];
  for (const [name, observed_at] of cases) {
    const fields = { [name]: { ...baseFields[name], observed_at } };
    const result = evaluateEvidenceFreshness({ fields, sourceRecord, decisionAt, refreshResult: refresh(fields) });
    assert.equal(result.fields[name].status, baseFields[name].status, name);
    assert.equal(result.freshness_status, 'fresh', name);
  }
});

test('source-record UTC listing and trust timestamps and explicit expiry are honored', () => {
  const fields = {
    price_cents: { ...baseFields.price_cents, observed_at: undefined },
    seller_name: { ...baseFields.seller_name, observed_at: undefined },
    website_domain: { ...baseFields.website_domain, observed_at: undefined },
  };
  const record = {
    ...sourceRecord,
    listing_observed_at_utc: '2026-12-24T11:59:59.999Z',
    seller_record: { verified_at_utc: '2026-12-24T11:59:59.999Z' },
    website_record: { verified_at_utc: '2026-12-24T11:59:59.999Z', expires_at_utc: decisionAt },
  };
  const result = evaluateEvidenceFreshness({ fields, sourceRecord: record, decisionAt, refreshResult: refresh(fields, record) });
  assert.equal(result.fields.price_cents.status, 'observed');
  assert.equal(result.fields.seller_name.status, 'observed');
  assert.equal(result.fields.website_domain.status, 'stale');
  assert.ok(result.reason_codes.includes('EXPIRED_EVIDENCE'));
});

test('missing, malformed, and future UTC timestamps block without qualifying evidence', () => {
  for (const [observed_at, reason] of [[undefined, 'MISSING_OR_INVALID_TIMESTAMP'], ['2026-12-24T11:00:00-01:00', 'MISSING_OR_INVALID_TIMESTAMP'], ['2026-12-24T12:00:01.000Z', 'FUTURE_TIMESTAMP']]) {
    const fields = { price_cents: { ...baseFields.price_cents, observed_at } };
    const result = checkPreApprovalEvidence({ fields, sourceRecord, decisionAt, refreshResult: refresh(fields) });
    assert.equal(result.decision, 'BLOCK');
    assert.ok(result.reason_codes.includes(reason));
  }
});

test('missing and non-UTC decision timestamps fail closed', () => {
  for (const value of [undefined, '2026-12-24T12:00:00+00:00']) {
    const result = checkPreApprovalEvidence({ fields: baseFields, sourceRecord, decisionAt: value, refreshResult: refresh() });
    assert.equal(result.decision, 'BLOCK');
    assert.ok(result.reason_codes.includes('INVALID_DECISION_TIMESTAMP'));
  }
});

test('source mismatch has its own status and block reason, separate from conflict', () => {
  const fields = { price_cents: { ...baseFields.price_cents, source_url: 'https://other.example/item' } };
  const result = checkPreApprovalEvidence({ fields, sourceRecord, decisionAt, refreshResult: refresh(fields) });
  assert.equal(result.evidence.fields.price_cents.status, 'source_mismatch');
  assert.ok(result.reason_codes.includes('SOURCE_MISMATCH'));
  assert.equal(result.reason_codes.includes('CONFLICTING_EVIDENCE'), false);
  assert.equal(result.decision, 'BLOCK');
});

test('refresh unavailable, incomplete, conflicting, inferred, unknown, and invalid evidence block', () => {
  const unavailable = checkPreApprovalEvidence({ fields: baseFields, sourceRecord, decisionAt, refreshResult: { status: 'unavailable' } });
  assert.equal(unavailable.decision, 'BLOCK');
  assert.ok(unavailable.reason_codes.includes('REFRESH_UNAVAILABLE'));

  const successWithoutEvidence = checkPreApprovalEvidence({ fields: baseFields, sourceRecord, decisionAt, refreshResult: { status: 'success' } });
  assert.equal(successWithoutEvidence.decision, 'BLOCK');

  for (const status of ['conflicting', 'inferred', 'unknown', 'invalid']) {
    const fields = { price_cents: { ...baseFields.price_cents, status, value: status === 'unknown' || status === 'invalid' ? null : 1299 } };
    const result = checkPreApprovalEvidence({ fields, sourceRecord, decisionAt, refreshResult: refresh(fields) });
    assert.equal(result.decision, 'BLOCK', status);
  }
});

test('successful refresh replaces stale original observations with source-attributable fresh values', () => {
  const staleFields = { price_cents: { ...baseFields.price_cents, observed_at: '2026-12-24T11:00:00.000Z' } };
  const currentFields = { price_cents: { ...baseFields.price_cents, observed_at: decisionAt } };
  const result = checkPreApprovalEvidence({
    fields: staleFields, sourceRecord, decisionAt, refreshResult: refresh(currentFields),
  });
  assert.equal(result.decision, 'READY');
  assert.equal(result.evidence.fields.price_cents.status, 'observed');
});

test('pre-approval check blocks conflicting claims carried by the field map', () => {
  const fields = { price_cents: { ...baseFields.price_cents, status: 'conflicting' } };
  const result = checkPreApprovalEvidence({ fields, sourceRecord, decisionAt, refreshResult: refresh(fields) });
  assert.equal(result.decision, 'BLOCK');
  assert.ok(result.reason_codes.includes('CONFLICTING_EVIDENCE'));
});
