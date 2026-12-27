import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudit } from '../src/audit.js';
import { preparePostgresTest } from './helpers/postgres.js';

test('PostgreSQL audit events form an ordered verifiable chain and tampering is detected', async (t) => {
  const { database, pool, userId, asUser } = await preparePostgresTest(t);
  const audit = createAudit(database);
  const previous = await pool.query('SELECT hash FROM audit_events WHERE chain_version=2 AND chain_id=$1 ORDER BY chain_seq DESC LIMIT 1', [`user:${userId}`]);
  const first = await asUser(() => audit.append({ actor: 'buyer', event_type: 'MANDATE_CONFIRMED', mandate_id: 'm1', payload: { version: 1 } }));
  const second = await asUser(() => audit.append({ actor: 'agent', event_type: 'PROPOSAL_CREATED', mandate_id: 'm1', proposal_id: 'p1', payload: { total: 1234 } }));
  assert.equal(first.prev_hash, previous.rows[0]?.hash.trim() ?? '');
  assert.equal(second.prev_hash, first.hash);
  assert.equal((await audit.verifyChain()).ok, true);
  // Ordinary UPDATE must be rejected by the append-only database trigger.
  await assert.rejects(pool.query("UPDATE audit_events SET payload='\"tampered\"'::jsonb WHERE id=$1", [first.id]), (err) => err.code === '55000');
  const original = await pool.query('SELECT payload FROM audit_events WHERE id=$1', [first.id]);
  await pool.query('ALTER TABLE audit_events DISABLE TRIGGER trg_audit_events_append_only');
  try {
    try {
      await pool.query("UPDATE audit_events SET payload='\"tampered\"'::jsonb WHERE id=$1", [first.id]);
      const broken = await audit.verifyChain();
      assert.equal(broken.ok, false);
      assert.equal(broken.broken_at, first.id);
      assert.equal(broken.reason, 'HASH_OR_LINK_MISMATCH');
    } finally {
      await pool.query('UPDATE audit_events SET payload=$1::jsonb WHERE id=$2', [JSON.stringify(original.rows[0].payload), first.id]);
    }
  } finally {
    await pool.query('ALTER TABLE audit_events ENABLE TRIGGER trg_audit_events_append_only');
  }
  assert.equal((await audit.verifyChain()).ok, true);
  const ownEvents = await asUser(() => audit.list({ mandate_id: 'm1' }));
  assert.ok(ownEvents.some((event) => event.hash === first.hash));
  assert.ok(ownEvents.every((event) => event.owner_id === userId));
});

test('concurrent PostgreSQL audit appends serialize without breaking the chain', async (t) => {
  const { database, asUser } = await preparePostgresTest(t);
  const audit = createAudit(database);
  const records = await asUser(() => Promise.all(Array.from({ length: 8 }, (_, index) =>
    audit.append({ actor: 'agent', event_type: 'CONCURRENT_TEST', payload: { index } }))));
  assert.equal(new Set(records.map((event) => event.id)).size, 8);
  assert.equal((await audit.verifyChain()).ok, true);
});
