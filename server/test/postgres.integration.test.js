import { fixtureOffer } from './helpers/purchase-evidence.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { migrate } from '../src/migratePostgres.js';
import { createDatabase, getMandate, getProposal, saveMandate, saveProposal, saveEvaluation, consumeRateLimit, reserveCapture } from '../src/db.js';
import { createAuthService } from '../src/auth.js';
import { createAudit } from '../src/audit.js';
import { runWithUser } from '../src/requestContext.js';
import { createPaymentsRouter } from '../src/routes/payments.js';
import { verifiedMouse, mouseEvidence } from './helpers/purchase-evidence.js';
import express from 'express';
import { assertTestDatabase, preparePostgresTest } from './helpers/postgres.js';

const url = process.env.TEST_DATABASE_URL;
test('PostgreSQL runtime integration: migrations, authentication, isolation, transactions and audit', async (t) => {
  if (!url) throw new Error('Set TEST_DATABASE_URL to a dedicated PostgreSQL test database.');
  if (!process.env.DATABASE_URL) throw new Error('Use npm run test:integration to prepare the isolated test schema.');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 5000,
    ssl: process.env.PGSSLMODE === 'disable' ? false : process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : { rejectUnauthorized: true } });
  await assertTestDatabase(pool, url);
  const database = createDatabase(pool);
  const createdUserIds = [];
  t.after(async () => {
    try {
      if (createdUserIds.length) {
        await pool.query('DELETE FROM users WHERE user_id=ANY($1::uuid[])', [createdUserIds]);
      }
    } finally {
      await database.close();
    }
  });
  await migrate(pool);
  await migrate(pool);
  assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1);

  const auth = createAuthService({ database });
  const suffix = randomUUID();
  const first = await auth.register({ email: `pg-${suffix}@example.test`, password: 'long-password-for-pg-test' });
  createdUserIds.push(first.user.user_id);
  const second = await auth.register({ email: `pg-other-${suffix}@example.test`, password: 'long-password-for-pg-test' });
  createdUserIds.push(second.user.user_id);
  assert.equal((await auth.login({ email: first.user.email, password: 'long-password-for-pg-test' })).user.user_id, first.user.user_id);
  const resolved = await auth.resolve(first.rawToken);
  assert.equal(resolved.user_id, first.user.user_id);
  await auth.revoke(first.rawToken);
  assert.equal(await auth.resolve(first.rawToken), null);
  const concurrentSessions = await Promise.all(Array.from({ length: 8 }, () =>
    auth.login({ email: first.user.email, password: 'long-password-for-pg-test' })));
  assert.equal(new Set(concurrentSessions.map((session) => session.rawToken)).size, 8);

  const mandate = { mandate_id: `pg-${suffix}`, version: 1, status: 'active', max_total_cents: 1000, updated_at: new Date().toISOString() };
  await runWithUser(first.user.user_id, () => saveMandate(mandate, database));
  assert.equal((await runWithUser(first.user.user_id, () => getMandate(mandate.mandate_id, database)))?.mandate_id, mandate.mandate_id);
  assert.equal(await runWithUser(second.user.user_id, () => getMandate(mandate.mandate_id, database)), null);
  await assert.rejects(runWithUser(second.user.user_id, () => saveMandate({ ...mandate, status: 'revoked' }, database)),
    (error) => error.code === 'OWNER_CONFLICT');
  await Promise.all([2, 3].map((version) => runWithUser(first.user.user_id, () =>
    saveMandate({ ...mandate, version, status: `concurrent-${version}` }, database))));
  const concurrentMandate = await runWithUser(first.user.user_id, () => getMandate(mandate.mandate_id, database));
  assert.ok([2, 3].includes(concurrentMandate.version));
  assert.equal(concurrentMandate.status, `concurrent-${concurrentMandate.version}`);

  const proposal = { proposal_id: `proposal-${suffix}`, mandate_id: mandate.mandate_id, mandate_version: 1,
    status: 'ORDER_CREATED', source: 'protected', currency: 'USD', items: [{ sku: 'sku-1' }], total_cents: 100,
    paypal_order_id: 'order-test', created_at: new Date().toISOString() };
  await runWithUser(first.user.user_id, () => saveProposal(proposal, database));
  await assert.rejects(pool.query(`INSERT INTO proposals(proposal_id,mandate_id,mandate_version,owner_id,status,source,json)
    VALUES($1,$2,1,$3,'DRAFT','protected','{}'::jsonb)`, [`bad-${suffix}`, mandate.mandate_id, second.user.user_id]),
  (error) => error.code === '23503');
  const reservations = await Promise.all(Array.from({ length: 10 }, () =>
    runWithUser(first.user.user_id, () => reserveCapture(proposal.proposal_id, undefined, database))));
  assert.equal(reservations.filter(Boolean).length, 1);
  assert.equal((await runWithUser(first.user.user_id, () => getProposal(proposal.proposal_id, database))).status, 'CAPTURE_PENDING');

  const evaluation = { evaluation_id: `evaluation-${suffix}`, mandate_id: mandate.mandate_id, decision: 'ALLOW', created_at: new Date().toISOString() };
  await Promise.all(Array.from({ length: 5 }, () => runWithUser(first.user.user_id, () => saveEvaluation(evaluation, database))));
  assert.equal((await pool.query('SELECT count(*)::integer AS count FROM evaluations WHERE evaluation_id=$1', [evaluation.evaluation_id])).rows[0].count, 1);

  const bucket = `pg-test:${suffix}`;
  const hits = await Promise.all(Array.from({ length: 12 }, () => consumeRateLimit(bucket, { limit: 5, windowMs: 60_000, database })));
  assert.equal(hits.filter((entry) => entry.allowed).length, 5);
  await assert.rejects(database.transaction(async (tx) => {
    await tx.query('INSERT INTO users(user_id,email,password_hash) VALUES($1,$2,$3)', [randomUUID(), `rollback-${suffix}@example.test`, 'x']);
    throw new Error('force rollback');
  }), /force rollback/);
  assert.equal((await pool.query('SELECT 1 FROM users WHERE email=$1', [`rollback-${suffix}@example.test`])).rowCount, 0);

  const audit = createAudit(database);
  const event = await runWithUser(second.user.user_id, () => audit.append({ actor: 'test', event_type: 'PG_INTEGRATION', payload: { id: suffix } }));
  assert.equal(event.owner_id, second.user.user_id);
  assert.equal((await audit.verifyChain()).ok, true);

  // Independent pooled queries queue and recover after concurrent connections are busy.
  await Promise.all(Array.from({ length: 12 }, () => pool.query('SELECT pg_sleep(0.01)')));
  assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1);
});

test('payment status and audit writes roll back together when audit persistence fails', async (t) => {
  const { database, pool, userId } = await preparePostgresTest(t);
  const suffix = randomUUID();
  const product = verifiedMouse({ product_id: `product-${suffix}`, merchant_id: 'merchant-test', price_cents: 100, currency: 'USD',
    category: 'mouse', is_bundle: false, domain: 'shop.example', first_party: true });
  const mandate = { mandate_id: `mandate-${suffix}`, version: 1, status: 'active', expires_at: '2099-01-01T00:00:00.000Z',
    kind: 'task', item_category: 'mouse', item_query: 'mouse', currency: 'USD', max_unit_price_cents: 1000, max_total_cents: 1000, quantity_max: 1, allowed_merchant_ids: [],
    allowed_domains: ['shop.example'], allow_bundles: false, allow_addons: false, require_first_party: false };
  await runWithUser(userId, () => saveMandate(mandate, database));
  const proposal = { proposal_id: `pay-${suffix}`, mandate_id: mandate.mandate_id, mandate_version: 1, merchant_id: product.merchant_id,
    currency: 'USD', items: [{ sku: product.product_id, name: 'Mouse', quantity: 1, unit_price_cents: 100 }], total_cents: 100,
    source: 'protected', status: 'ALLOWED', paypal_order_id: null, evidence: mouseEvidence(product),
    created_at: new Date().toISOString() };
  await runWithUser(userId, () => saveProposal(proposal, database));
  const mount = (append) => {
    const app = express(); app.use(express.json());
    app.use((req, res, next) => runWithUser(userId, next));
    app.use('/api', createPaymentsRouter({ resolveOffer: fixtureOffer, paypal: { createOrder: async () => ({ id: `order-${suffix}` }) },
      storage: { ...awaitableStorage(database), db: database }, append,
      catalogueProducts: () => new Map([[product.product_id, product]]), requireApproval: false }));
    return app;
  };
  const failing = mount(async () => { throw new Error('audit unavailable'); });
  const failServer = failing.listen(0);
  t.after(() => new Promise((resolve) => failServer.close(resolve)));
  await new Promise((resolve) => failServer.once('listening', resolve));
  const path = `/api/proposals/${proposal.proposal_id}/checkout`;
  const failed = await fetch(`http://127.0.0.1:${failServer.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(failed.status, 500);
  assert.equal((await runWithUser(userId, () => getProposal(proposal.proposal_id, database))).status, 'ALLOWED');
  assert.equal((await pool.query("SELECT count(*)::integer AS count FROM audit_events WHERE proposal_id=$1 AND event_type='ORDER_CREATED'", [proposal.proposal_id])).rows[0].count, 0);

  const { list } = await import('../src/audit.js');
  const success = mount((event, tx) => import('../src/audit.js').then(({ append }) => append(event, tx)));
  const server = success.listen(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const completed = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(completed.status, 201);
  assert.equal((await runWithUser(userId, () => getProposal(proposal.proposal_id, database))).status, 'ORDER_CREATED');
  assert.ok((await runWithUser(userId, () => list({ proposal_id: proposal.proposal_id }))).some((event) => event.event_type === 'ORDER_CREATED'));
});

function awaitableStorage(database) {
  return {
    getProposal: (id) => getProposal(id, database),
    getMandate: (id) => getMandate(id, database),
    saveProposal: (value, tx = database) => saveProposal(value, tx),
    listCapturedSkus: async () => [],
  };
}
