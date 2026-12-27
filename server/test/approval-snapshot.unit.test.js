import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  ApprovalConfigError,
  buildApprovalSnapshot,
  canonicalize,
  fingerprintCheckoutRequest,
  getApprovalKeyConfig,
  signSnapshot,
  verifySnapshotIntegrity,
} from '../src/approvals/snapshot.js';
import { hasPurchaseRelevantChange } from '../src/db.js';

const testSecret = randomBytes(32).toString('hex');
const prevSecret = randomBytes(32).toString('hex');
const testEnv = { APPROVAL_HMAC_SECRET: testSecret, APPROVAL_HMAC_KEY_ID: 'test-v1' };

function sampleSnapshotInput() {
  const mandate = { mandate_id: 'm-1', version: 2, status: 'active' };
  const proposal = {
    proposal_id: 'p-1',
    version: 1,
    merchant_id: 'm_acme',
    currency: 'USD',
    items: [{ sku: 'p_ok_1', name: 'Optical Mouse', quantity: 1, unit_price_cents: 2499 }],
    total_cents: 2499,
    payment_mode: 'store_checkout',
    checkout_mode: 'gateway',
    simulated: false,
    payment_observation: {
      title: 'Acme Optical Mouse',
      text: 'Reliable wired optical mouse',
      seller: 'Acme Peripherals',
      domain: 'acme.localhost',
      url: 'http://acme.localhost:3000/demo-store/p_ok_1.html',
      source: 'curated',
      content_hash: 'a'.repeat(64),
    },
    evidence: { evaluated_at: '2026-12-19T00:00:00.000Z' },
  };
  return {
    approvalId: '11111111-1111-4111-8111-111111111111',
    userId: '22222222-2222-4222-8222-222222222222',
    mandate,
    proposal,
    evaluation: { evaluation_id: 'eval-1' },
    policyDecision: { decision: 'ALLOW', reasons: [], checks: [{ code: 'PRICE', passed: true, source: 'deterministic' }] },
    approvedAt: '2026-12-19T00:01:00.000Z',
    expiresAt: '2026-12-19T00:16:00.000Z',
  };
}

test('canonicalize produces stable output regardless of key order', () => {
  const a = { z: 1, a: { d: true, b: [3, 2, { y: 'x', a: null }] } };
  const b = { a: { b: [3, 2, { a: null, y: 'x' }], d: true }, z: 1 };
  assert.equal(canonicalize(a), canonicalize(b));
  assert.equal(canonicalize({ n: -0 }), '{"n":0}');
  assert.equal(canonicalize({ a: 1, b: undefined }), '{"a":1}');
  assert.throws(() => canonicalize({ bad: Number.NaN }), TypeError);
});

test('approval snapshot includes required fields and signs/verifies with SHA-256 and HMAC-SHA256', () => {
  const snapshot = buildApprovalSnapshot(sampleSnapshotInput());
  assert.equal(snapshot.approval_id, '11111111-1111-4111-8111-111111111111');
  assert.equal(snapshot.user_id, '22222222-2222-4222-8222-222222222222');
  assert.equal(snapshot.mandate_id, 'm-1');
  assert.equal(snapshot.mandate_version, 2);
  assert.equal(snapshot.proposal_id, 'p-1');
  assert.equal(snapshot.proposal_version, 1);
  assert.equal(snapshot.quantity, 1);
  assert.equal(snapshot.unit_price_cents, 2499);
  assert.equal(snapshot.total_cents, 2499);
  assert.equal(snapshot.currency, 'USD');
  assert.equal(snapshot.product.merchant_id, 'm_acme');
  assert.equal(snapshot.policy_evaluation.decision, 'ALLOW');

  const signed = signSnapshot(snapshot, testEnv);
  assert.match(signed.snapshot_sha256, /^[a-f0-9]{64}$/);
  assert.match(signed.snapshot_hmac, /^[a-f0-9]{64}$/);
  assert.equal(signed.hmac_key_id, 'test-v1');

  const valid = verifySnapshotIntegrity({ snapshot, ...signed }, testEnv);
  assert.deepEqual(valid, { ok: true, reason: null });
});

test('snapshot integrity rejects tampered snapshot, wrong HMAC, and forged hash+payload', () => {
  const snapshot = buildApprovalSnapshot(sampleSnapshotInput());
  const signed = signSnapshot(snapshot, testEnv);

  const tampered = { ...snapshot, total_cents: 1 };
  assert.equal(verifySnapshotIntegrity({ snapshot: tampered, ...signed }, testEnv).reason, 'SHA256_MISMATCH');

  // Recomputing the public SHA-256 without the server HMAC secret still fails verification.
  const forgedHash = signSnapshot(tampered, { APPROVAL_HMAC_SECRET: randomBytes(32).toString('hex'), APPROVAL_HMAC_KEY_ID: 'test-v1' });
  assert.equal(verifySnapshotIntegrity({ snapshot: tampered, snapshot_sha256: forgedHash.snapshot_sha256, snapshot_hmac: signed.snapshot_hmac, hmac_key_id: signed.hmac_key_id }, testEnv).reason, 'HMAC_MISMATCH');
  assert.equal(verifySnapshotIntegrity({ snapshot: tampered, snapshot_sha256: forgedHash.snapshot_sha256, snapshot_hmac: forgedHash.snapshot_hmac, hmac_key_id: signed.hmac_key_id }, testEnv).reason, 'HMAC_MISMATCH');
});

test('signing configuration fails closed when missing or invalid and supports key rotation', () => {
  assert.throws(() => getApprovalKeyConfig({}), ApprovalConfigError);
  assert.throws(() => getApprovalKeyConfig({ APPROVAL_HMAC_SECRET: 'too-short' }), ApprovalConfigError);
  assert.throws(() => getApprovalKeyConfig({ APPROVAL_HMAC_SECRET: testSecret, APPROVAL_HMAC_PREVIOUS_SECRETS: 'not-json' }), ApprovalConfigError);

  const snapshot = buildApprovalSnapshot(sampleSnapshotInput());
  const oldSigned = signSnapshot(snapshot, { APPROVAL_HMAC_SECRET: prevSecret, APPROVAL_HMAC_KEY_ID: 'v0' });

  // Without previous secret configured, old key fails closed.
  assert.equal(verifySnapshotIntegrity({ snapshot, ...oldSigned }, testEnv).reason, 'UNKNOWN_KEY_ID');

  // With rotation configured, old key verifies while new snapshots use test-v1.
  const rotatedEnv = {
    APPROVAL_HMAC_SECRET: testSecret,
    APPROVAL_HMAC_KEY_ID: 'test-v1',
    APPROVAL_HMAC_PREVIOUS_SECRETS: JSON.stringify({ v0: prevSecret }),
  };
  assert.equal(verifySnapshotIntegrity({ snapshot, ...oldSigned }, rotatedEnv).ok, true);
  assert.equal(signSnapshot(snapshot, rotatedEnv).hmac_key_id, 'test-v1');
  assert.equal(verifySnapshotIntegrity({ snapshot, ...oldSigned }, {}).reason, 'SIGNING_NOT_CONFIGURED');
});

test('hasPurchaseRelevantChange detects only purchase-relevant mandate changes', () => {
  const base = {
    mandate_id: 'm1', version: 1, status: 'active', max_total_cents: 5000, max_unit_price_cents: 5000,
    quantity_max: 1, currency: 'USD', allowed_merchant_ids: ['m_acme'], allowed_domains: ['acme.localhost'],
    allow_bundles: false, allow_addons: false, require_first_party: false, item_category: 'mouse',
    item_query: 'mouse', category_terms: ['mouse'], expires_at: '2099-01-01T00:00:00.000Z', notes: ['a'],
  };
  assert.equal(hasPurchaseRelevantChange(base, { ...base, notes: ['b'] }), false);
  assert.equal(hasPurchaseRelevantChange(base, { ...base, max_total_cents: 4000 }), true);
  assert.equal(hasPurchaseRelevantChange(base, { ...base, allowed_domains: ['other.example'] }), true);
  assert.equal(hasPurchaseRelevantChange(base, { ...base, status: 'revoked' }), true);
});

test('fingerprintCheckoutRequest is deterministic and sensitive to payload changes', () => {
  const base = { proposalId: 'p1', approvalId: 'a1', userId: 'u1', items: [{ sku: 's1', quantity: 1, unit_price_cents: 100 }], totalCents: 100, currency: 'USD' };
  assert.equal(fingerprintCheckoutRequest(base), fingerprintCheckoutRequest({ ...base }));
  assert.notEqual(fingerprintCheckoutRequest(base), fingerprintCheckoutRequest({ ...base, approvalId: 'a2' }));
  assert.notEqual(fingerprintCheckoutRequest(base), fingerprintCheckoutRequest({ ...base, totalCents: 101 }));
});
