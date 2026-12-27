import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getMandate, getProposal, getEvaluation, saveMandate, saveProposal, saveEvaluation, reserveCapture } from '../src/db.js';
import { createAudit } from '../src/audit.js';
import { preparePostgresTest } from './helpers/postgres.js';
import { normalizeProductEvidence } from '../src/llm/productProvenance.js';

function records() {
  const suffix = randomUUID();
  const mandate = { mandate_id: `mandate-${suffix}`, version: 1, status: 'active', max_total_cents: 2500,
    updated_at: new Date().toISOString() };
  const proposal = { proposal_id: `proposal-${suffix}`, mandate_id: mandate.mandate_id, mandate_version: 1,
    status: 'ORDER_CREATED', source: 'protected', currency: 'USD', total_cents: 2499,
    items: [{ sku: 'mouse', quantity: 1, unit_price_cents: 2499 }], created_at: new Date().toISOString() };
  const evaluation = { evaluation_id: `evaluation-${suffix}`, mandate_id: mandate.mandate_id,
    decision: 'ALLOW', created_at: new Date().toISOString() };
  return { mandate, proposal, evaluation };
}

test('PostgreSQL round-trips provenance in observations and proposal evidence', async (t) => {
  const { database, asUser } = await preparePostgresTest(t);
  const { mandate, proposal, evaluation } = records();
  const provenance = normalizeProductEvidence({ title: ' Mouse ', merchant_name: 'Store',
    url: 'invalid URL', price_cents: 2499, currency: 'usd', source: 'catalogue' },
  { category_label: 'mouse', claimed_price_cents: 2599 },
  { observedAt: '2026-01-01T00:00:00.000Z', provider: 'groq', model: 'fixture-model', mode: 'replay' });
  await asUser(async () => {
    await database.transaction(async (tx) => {
      await saveMandate(mandate, tx);
      await saveEvaluation({ ...evaluation, observation: { field_provenance: provenance } }, tx);
      await saveProposal({ ...proposal, evidence: { field_provenance: provenance } }, tx);
    });
    const storedObservation = (await getEvaluation(evaluation.evaluation_id, database)).observation.field_provenance;
    const storedEvidence = (await getProposal(proposal.proposal_id, database)).evidence.field_provenance;
    for (const stored of [storedObservation, storedEvidence]) {
      assert.deepEqual(stored, provenance);
      assert.equal(stored.fields.title.original, ' Mouse ');
      assert.equal(stored.fields.title.value, 'Mouse');
      assert.equal(stored.fields.llm_price_cents.provider, 'groq');
      assert.equal(stored.fields.llm_price_cents.model, 'fixture-model');
      assert.equal(stored.fields.url.status, 'invalid');
      assert.equal(stored.fields.availability.status, 'unknown');
      assert.equal(stored.independently_verified, false);
      assert.deepEqual(stored.conflicts, ['price_cents']);
    }
  });
});

test('PostgreSQL persists related application records and rolls back a failed payment update', async (t) => {
  const { database, pool, asUser } = await preparePostgresTest(t);
  const { mandate, proposal, evaluation } = records();
  const audit = createAudit(database);
  await asUser(async () => {
    await database.transaction(async (tx) => {
      await saveMandate(mandate, tx);
      await saveEvaluation(evaluation, tx);
      await saveProposal(proposal, tx);
    });
    assert.equal((await getMandate(mandate.mandate_id, database)).max_total_cents, 2500);
    assert.equal((await getEvaluation(evaluation.evaluation_id, database)).decision, 'ALLOW');
    assert.equal((await getProposal(proposal.proposal_id, database)).total_cents, 2499);
    await assert.rejects(database.transaction(async (tx) => {
      await saveProposal({ ...proposal, status: 'CAPTURED' }, tx);
      await audit.append({ actor: 'system', event_type: 'PAYMENT_CAPTURED', mandate_id: mandate.mandate_id,
        proposal_id: proposal.proposal_id, payload: { amount_cents: 2499 } }, tx);
      throw new Error('simulated transaction failure');
    }), /simulated transaction failure/);
    assert.equal((await getProposal(proposal.proposal_id, database)).status, 'ORDER_CREATED');
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM audit_events WHERE proposal_id=$1', [proposal.proposal_id])).rows[0].count, 0);
    await database.transaction(async (tx) => {
      await saveProposal({ ...proposal, status: 'CAPTURED' }, tx);
      await audit.append({ actor: 'system', event_type: 'PAYMENT_CAPTURED', mandate_id: mandate.mandate_id,
        proposal_id: proposal.proposal_id, payload: { amount_cents: 2499 } }, tx);
    });
    assert.equal((await getProposal(proposal.proposal_id, database)).status, 'CAPTURED');
    assert.equal((await audit.list({ proposal_id: proposal.proposal_id })).length, 1);
  });
});

test('PostgreSQL concurrent writes and capture reservations use independent connections', async (t) => {
  const { database, pool, asUser } = await preparePostgresTest(t);
  const { mandate, proposal, evaluation } = records();
  const other = records();
  const clients = [];
  try {
    clients.push(await pool.connect());
    clients.push(await pool.connect());
    const pids = await Promise.all(clients.map((client) => client.query('SELECT pg_backend_pid() AS pid')));
    assert.notEqual(pids[0].rows[0].pid, pids[1].rows[0].pid);
    await asUser(async () => {
      await saveMandate(mandate, clients[0]);
      await Promise.all([saveMandate({ ...mandate, version: 2 }, clients[0]), saveMandate(other.mandate, clients[1])]);
      await Promise.all([saveMandate({ ...mandate, version: 3 }, clients[0]), saveMandate({ ...mandate, version: 4 }, clients[1])]);
      assert.ok([3, 4].includes((await getMandate(mandate.mandate_id, clients[0])).version));
      assert.equal((await getMandate(other.mandate.mandate_id, clients[1])).version, 1);
      const writes = Array.from({ length: 6 }, (_, index) => ({
        proposal: { ...proposal, proposal_id: `${proposal.proposal_id}-${index}` },
        evaluation: { ...evaluation, evaluation_id: `${evaluation.evaluation_id}-${index}` },
      }));
      await Promise.all(clients.map(async (client, clientIndex) => {
        for (let index = clientIndex; index < writes.length; index += clients.length) {
          await saveProposal(writes[index].proposal, client);
          await saveEvaluation(writes[index].evaluation, client);
        }
      }));
      const counts = await clients[0].query('SELECT (SELECT count(*)::integer FROM proposals WHERE mandate_id=$1) AS proposals, (SELECT count(*)::integer FROM evaluations WHERE mandate_id=$1) AS evaluations', [mandate.mandate_id]);
      assert.deepEqual(counts.rows[0], { proposals: 6, evaluations: 6 });
      const reservations = await Promise.all(clients.map((client) => reserveCapture(writes[0].proposal.proposal_id, undefined, client)));
      assert.equal(reservations.filter(Boolean).length, 1);
    });
  } finally { for (const client of clients) client.release(); }
  assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1);
});
