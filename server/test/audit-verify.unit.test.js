import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createAudit, canonicalizeAudit } from '../src/audit.js';

const sha256 = (prev, fields) => createHash('sha256').update(prev + canonicalizeAudit(fields)).digest('hex');

function makeV2Row({ id, chain_id = 'user:u1', chain_seq = 1, ts = '2026-12-19T00:00:00.000Z', actor = 'user', event_type = 'TEST', owner_id = 'u1', mandate_id = null, proposal_id = null, payload = { a: 1 }, prev_hash = '' }) {
  const fields = {
    id, chain_id, chain_seq, chain_version: 2, ts, actor, event_type, owner_id, mandate_id, proposal_id,
    payload: canonicalizeAudit(payload), prev_hash,
  };
  return { ...fields, payload, hash: sha256(prev_hash, fields) };
}

function makeLegacyRow({ id, ts = '2026-12-19T00:00:00.000Z', actor = 'user', event_type = 'LEGACY', owner_id = 'u1', mandate_id = null, proposal_id = null, payload = { ok: true }, prev_hash = '' }) {
  const base = { id, ts, actor, event_type, mandate_id, proposal_id, payload: canonicalizeAudit(payload), prev_hash };
  const fields = owner_id === null ? base : { ...base, owner_id };
  return { ...fields, payload, chain_version: 1, hash: sha256(prev_hash, fields) };
}

function mockDb(legacyRows = [], v2Rows = []) {
  return {
    query: async (sql) => {
      if (sql.includes('chain_version=1')) return { rows: legacyRows, rowCount: legacyRows.length };
      if (sql.includes('chain_version=2')) return { rows: v2Rows, rowCount: v2Rows.length };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
}

test('verifyChain handles decoded JSONB string payloads without JSON.parse corruption', async () => {
  const r1 = makeV2Row({ id: 1, chain_seq: 1, payload: 'hello world' });
  const r2 = makeV2Row({ id: 2, chain_seq: 2, payload: '123', prev_hash: r1.hash });
  const audit = createAudit(mockDb([], [r1, r2]));
  const result = await audit.verifyChain();
  assert.equal(result.ok, true);
  assert.equal(result.chains['user:u1'].length, 2);
});

test('verifyChain detects tampered plain-string payload without throwing SyntaxError', async () => {
  const r1 = makeV2Row({ id: 10, chain_seq: 1, payload: { version: 1 } });
  const tampered = { ...r1, payload: 'tampered' };
  const audit = createAudit(mockDb([], [tampered]));
  const result = await audit.verifyChain();
  assert.deepEqual(result, { ok: false, broken_at: 10, chain_id: 'user:u1', reason: 'HASH_OR_LINK_MISMATCH' });
});

test('verifyChain reports structured MALFORMED_RECORD instead of throwing or skipping', async () => {
  const r1 = makeV2Row({ id: 20, chain_seq: 1, payload: { a: 1 } });
  const badTs = { ...r1, ts: 'not-a-timestamp' };
  const auditTs = createAudit(mockDb([], [badTs]));
  assert.deepEqual(await auditTs.verifyChain(), { ok: false, broken_at: 20, chain_id: 'user:u1', reason: 'MALFORMED_RECORD' });

  const badHash = { ...r1, hash: null };
  const auditHash = createAudit(mockDb([], [badHash]));
  assert.deepEqual(await auditHash.verifyChain(), { ok: false, broken_at: 20, chain_id: 'user:u1', reason: 'MALFORMED_RECORD' });

  const badPayload = { ...r1, payload: Number.NaN };
  const badLegacy = makeLegacyRow({ id: 1, payload: { ok: true } });
  const auditLegacy = createAudit(mockDb([{ ...badLegacy, payload: 'tampered' }], [badPayload]));
  assert.deepEqual(await auditLegacy.verifyChain(), { ok: false, broken_at: 1, chain_id: 'legacy', reason: 'HASH_OR_LINK_MISMATCH' });
});

test('verifyChain preserves valid legacy chain alongside valid partitioned v2 chain', async () => {
  const l1 = makeLegacyRow({ id: 1, payload: 'legacy-note' });
  const v1 = makeV2Row({ id: 2, chain_seq: 1, payload: { version: 2 } });
  const audit = createAudit(mockDb([l1], [v1]));
  const result = await audit.verifyChain();
  assert.equal(result.ok, true);
  assert.equal(result.legacy_count, 1);
  assert.equal(result.chains['user:u1'].length, 1);
});
