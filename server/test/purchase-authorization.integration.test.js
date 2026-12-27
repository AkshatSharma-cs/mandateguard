import { inventory, demoTerms } from '../src/catalogue/demo.js';
import { paypalWebhook } from '../src/routes/payments.js';
import { readFile } from 'node:fs/promises';
import { webhook } from '../src/paypal/webhook.js';
import { paymentAttempts } from '../src/payments/attempts.js';
import { fixtureOffer } from './helpers/purchase-evidence.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { randomBytes, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import * as storage from '../src/db.js';
import {
  getMandate, getProposal, listCapturedSkus, saveEvaluation, saveMandate, saveProposal, updateMandateVersioned,
} from '../src/db.js';
import { createAudit } from '../src/audit.js';
import { createApprovalService, ApprovalError } from '../src/approvals/service.js';
import { signSnapshot } from '../src/approvals/snapshot.js';
import { createPaymentsRouter } from '../src/routes/payments.js';
import { verifiedMouse, mouseEvidence } from './helpers/purchase-evidence.js';
import { preparePostgresTest } from './helpers/postgres.js';

const testEnv = {
  PAYPAL_BUSINESS_EMAIL: 'merchant@example.invalid',
  APPROVAL_HMAC_SECRET: randomBytes(32).toString('hex'),
  APPROVAL_HMAC_KEY_ID: 'int-v1',
};

function makeFixtureData(now = new Date(), demo = false) {
  const suffix = randomUUID();
  const product = verifiedMouse(demo ? inventory()[0] : {
    product_id: `prod-${suffix}`,
    merchant_id: 'm_acme',
    variant_id: 'graphite',
    price_cents: 2499,
    currency: 'USD',
    category: 'mouse',
    is_bundle: false,
    domain: 'acme.localhost',
    first_party: true,
    title: 'Acme Mouse',
  }, now);
  const mandate = {
    mandate_id: `mandate-${suffix}`,
    kind: 'task',
    version: 1,
    status: 'active',
    expires_at: '2099-01-01T00:00:00.000Z',
    currency: 'USD',
    max_unit_price_cents: 5000,
    max_total_cents: 5000,
    quantity_max: 2,
    allowed_merchant_ids: [product.merchant_id],
    allowed_domains: [product.domain],
    allow_bundles: false,
    allow_addons: false,
    require_first_party: true,
    item_category: 'mouse',
    item_query: 'mouse',
    category_terms: ['mouse'],
    updated_at: new Date().toISOString(),
  };
  const proposal = {
    proposal_id: `proposal-${suffix}`,
    mandate_id: mandate.mandate_id,
    mandate_version: 1,
    version: 1,
    merchant_id: product.merchant_id,
    currency: 'USD',
    items: [{ sku: product.product_id, variant: product.variant_id, name: product.title, quantity: 1, unit_price_cents: product.price_cents }],
    total_cents: product.price_cents,
    payable_charges_known: true, payable_total_cents: product.price_cents, shipping_cents: 0, tax_cents: 0,
    source: 'protected',
    status: 'ALLOWED',
    checkout_mode: 'gateway',
    payment_mode: 'store_checkout',
    simulated: false,
    paypal_order_id: null,
    evidence: mouseEvidence(product),
    created_at: new Date().toISOString(),
  };
  return { suffix, product, mandate, proposal };
}

test('mandate versioning increments on purchase-relevant changes, detects conflicts, and invalidates old approvals', async (t) => {
  const { database, pool, userId, asUser } = await preparePostgresTest(t);
  const { mandate, proposal, product } = makeFixtureData();
  const audit = createAudit(database);
  const approvals = createApprovalService({ resolveOffer: fixtureOffer,
    database, append: audit.append, env: testEnv,
    catalogueProducts: () => new Map([[product.product_id, product]]),
  });

  await asUser(async () => {
    await saveMandate(mandate, database);
    await saveProposal(proposal, database);
    const approval = await approvals.createApproval({ proposalId: proposal.proposal_id, userId });
    assert.equal(approval.status, 'ACTIVE');
    assert.equal(approval.mandate_version, 1);

    // Non-purchase-relevant update keeps version unchanged.
    const minor = await updateMandateVersioned(mandate.mandate_id, { notes: ['harmless note'] }, { expectedVersion: 1, database });
    assert.equal(minor.versionChanged, false);
    assert.equal(minor.newVersion, 1);
    assert.equal((await approvals.getApproval(approval.approval_id, userId)).status, 'ACTIVE');

    // Optimistic concurrency rejects stale expectedVersion.
    await assert.rejects(
      updateMandateVersioned(mandate.mandate_id, { max_total_cents: 4000 }, { expectedVersion: 99, database }),
      (err) => err.code === 'MANDATE_VERSION_CONFLICT',
    );

    // Concurrent updates with the same expectedVersion allow exactly one winner.
    const concurrent = await Promise.allSettled([
      updateMandateVersioned(mandate.mandate_id, { max_total_cents: 3500 }, { expectedVersion: 1, database }),
      updateMandateVersioned(mandate.mandate_id, { max_total_cents: 3000 }, { expectedVersion: 1, database }),
    ]);
    assert.equal(concurrent.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(concurrent.filter((r) => r.status === 'rejected' && r.reason?.code === 'MANDATE_VERSION_CONFLICT').length, 1);

    // Version incremented to 2 and old approval bound to version 1 is invalidated.
    const latest = await getMandate(mandate.mandate_id, database);
    assert.equal(latest.version, 2);
    assert.equal((await approvals.getApproval(approval.approval_id, userId)).status, 'INVALIDATED');
    await assert.rejects(
      approvals.revalidateApproval({ approvalId: approval.approval_id, userId, proposalId: proposal.proposal_id }),
      (err) => err.code === 'APPROVAL_INVALIDATED',
    );
  });

  // DB-level trigger blocks mutation of immutable snapshot rows.
  await assert.rejects(
    pool.query('UPDATE purchase_approvals SET snapshot_sha256=$1 WHERE proposal_id=$2', ['0'.repeat(64), proposal.proposal_id]),
    (err) => err.code === '55000',
  );
});

test('approval revalidation rejects unauthorized users, expired approvals, tampered snapshots, and changed conditions', async (t) => {
  const first = await preparePostgresTest(t);
  const second = await preparePostgresTest(t);
  let now = new Date('2026-12-19T00:00:00.000Z');
  const { mandate, proposal, product } = makeFixtureData(now);
  const audit = createAudit(first.database);

  const service = createApprovalService({ resolveOffer: fixtureOffer,
    database: first.database, append: audit.append, env: testEnv, clock: () => now,
    catalogueProducts: () => new Map([[product.product_id, product]]),
  });

  await first.asUser(async () => {
    await saveMandate(mandate, first.database);
    await saveProposal(proposal, first.database);
    const approval = await service.createApproval({ proposalId: proposal.proposal_id, userId: first.userId, ttlOverrideMs: 60_000 });

    // Other user cannot read, revoke, or revalidate approval.
    assert.equal(await service.getApproval(approval.approval_id, second.userId), null);
    await assert.rejects(
      service.revalidateApproval({ approvalId: approval.approval_id, userId: second.userId, proposalId: proposal.proposal_id }),
      (err) => err.code === 'APPROVAL_NOT_FOUND',
    );

    // Changed price is rejected.
    await saveProposal({ ...proposal, total_cents: 9999 }, first.database);
    await assert.rejects(
      service.revalidateApproval({ approvalId: approval.approval_id, userId: first.userId, proposalId: proposal.proposal_id }),
      (err) => err.code === 'TOTAL_MISMATCH',
    );

    // Changed merchant is rejected.
    await saveProposal({ ...proposal, merchant_id: 'm_evil' }, first.database);
    await assert.rejects(
      service.revalidateApproval({ approvalId: approval.approval_id, userId: first.userId, proposalId: proposal.proposal_id }),
      (err) => err.code === 'MERCHANT_MISMATCH',
    );

    // Restoring proposal makes it valid again; advancing clock expires it.
    await saveProposal(proposal, first.database);
    const ok = await service.revalidateApproval({ approvalId: approval.approval_id, userId: first.userId, proposalId: proposal.proposal_id });
    assert.equal(ok.snapshot.total_cents, 2499);
    now = new Date(Date.parse(approval.expires_at) + 1);
    await assert.rejects(
      service.revalidateApproval({ approvalId: approval.approval_id, userId: first.userId, proposalId: proposal.proposal_id }),
      (err) => err.code === 'APPROVAL_EXPIRED',
    );

    // Tampered snapshot row detected via HMAC even when hash is forged.
    now = new Date('2026-12-19T00:00:00.000Z');
    const tamperedApproval = await service.createApproval({ proposalId: proposal.proposal_id, userId: first.userId });
    const badSnapshot = { ...tamperedApproval.snapshot, total_cents: 1 };
    const forged = signSnapshot(badSnapshot, { APPROVAL_HMAC_SECRET: randomBytes(32).toString('hex'), APPROVAL_HMAC_KEY_ID: 'int-v1' });
    await first.pool.query('ALTER TABLE purchase_approvals DISABLE TRIGGER trg_purchase_approvals_immutable');
    try {
      await first.pool.query('UPDATE purchase_approvals SET snapshot=$1::jsonb, snapshot_sha256=$2, snapshot_hmac=$3 WHERE approval_id=$4',
        [JSON.stringify(badSnapshot), forged.snapshot_sha256, forged.snapshot_hmac, tamperedApproval.approval_id]);
    } finally {
      await first.pool.query('ALTER TABLE purchase_approvals ENABLE TRIGGER trg_purchase_approvals_immutable');
    }
    await assert.rejects(
      service.revalidateApproval({ approvalId: tamperedApproval.approval_id, userId: first.userId, proposalId: proposal.proposal_id }),
      (err) => err.code === 'APPROVAL_INTEGRITY_INVALID',
    );
  });
});

test('idempotent checkout, single-use replay protection, concurrency, and failure recovery over PostgreSQL', async (t) => {
  const { database, pool, userId, asUser } = await preparePostgresTest(t);
  const { mandate, proposal, product, suffix } = makeFixtureData();
  const audit = createAudit(database);

  await asUser(async () => {
    await saveMandate(mandate, database);
    await saveProposal(proposal, database);
  });

  let createOrderCalls = 0;
  let providerBehavior = async () => ({ id: `order-${suffix}` });
  const storage = {
    db: database,
    getMandate: (id, tx, ownerId) => getMandate(id, tx ?? database, ownerId ?? userId),
    getProposal: (id, tx, ownerId) => getProposal(id, tx ?? database, ownerId ?? userId),
    getEvaluation: async () => null,
    saveProposal: (p, tx) => saveProposal(p, tx ?? database),
    listCapturedSkus: (id, tx, ownerId) => listCapturedSkus(id, tx ?? database, ownerId ?? userId),
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => asUser(() => next()));
  app.use('/api', createPaymentsRouter({ resolveOffer: fixtureOffer,
    storage,
    append: audit.append,
    env: testEnv,
    catalogueProducts: () => new Map([[product.product_id, product]]),
    paypal: {
      createOrder: async (input) => {
        createOrderCalls += 1;
        return providerBehavior(input);
      },
    },
  }));
  const server = app.listen(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Checkout without approval must be rejected.
  const noApproval = await fetch(`${base}/api/proposals/${proposal.proposal_id}/checkout`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(noApproval.status, 409);
  assert.equal((await noApproval.json()).error.code, 'APPROVAL_REQUIRED');

  // Create explicit approval.
  const approvalRes = await fetch(`${base}/api/proposals/${proposal.proposal_id}/approvals`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(approvalRes.status, 201);
  const { approval } = await approvalRes.json();

  // Concurrent checkout attempts with distinct idempotency keys yield exactly one provider call.
  const race = await Promise.all([
    fetch(`${base}/api/proposals/${proposal.proposal_id}/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': `key-a-${suffix}` },
      body: JSON.stringify({ approval_id: approval.approval_id }),
    }),
    fetch(`${base}/api/proposals/${proposal.proposal_id}/checkout`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': `key-b-${suffix}` },
      body: JSON.stringify({ approval_id: approval.approval_id }),
    }),
  ]);
  assert.equal(createOrderCalls, 1);
  assert.equal(race.filter((r) => r.status === 201).length, 1);
  assert.equal(race.filter((r) => r.status === 409).length, 1);

  const winnerIndex = race.findIndex((r) => r.status === 201);
  const winnerKey = winnerIndex === 0 ? `key-a-${suffix}` : `key-b-${suffix}`;
  const winnerBody = await race[winnerIndex].json();

  // Replaying the same idempotency key with the same payload returns the existing result.
  const replay = await fetch(`${base}/api/proposals/${proposal.proposal_id}/checkout`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': winnerKey },
    body: JSON.stringify({ approval_id: approval.approval_id }),
  });
  assert.equal(replay.status, 201);
  const replayBody = await replay.json();
  assert.equal(replayBody.paypal_order_id, winnerBody.paypal_order_id);
  assert.equal(replayBody.idempotent_replay, true);
  assert.equal(createOrderCalls, 1);

  // Reusing the same idempotency key with a different approval_id fails with conflict.
  const reuseConflict = await fetch(`${base}/api/proposals/${proposal.proposal_id}/checkout`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': winnerKey },
    body: JSON.stringify({ approval_id: randomUUID() }),
  });
  assert.equal(reuseConflict.status, 409);
  assert.equal((await reuseConflict.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');

  // Ambiguous provider failure (timeout) retains CONSUMING/STARTED state for safe reconciliation.
  const f2 = makeFixtureData();
  await asUser(async () => {
    await saveMandate(f2.mandate, database);
    await saveProposal(f2.proposal, database);
  });
  const app2 = express();
  app2.use(express.json());
  app2.use((req, _res, next) => asUser(() => next()));
  app2.use('/api', createPaymentsRouter({ resolveOffer: fixtureOffer,
    storage,
    append: audit.append,
    env: testEnv,
    catalogueProducts: () => new Map([[f2.product.product_id, f2.product]]),
    paypal: {
      createOrder: async () => {
        const err = new Error('network timeout');
        err.code = 'ETIMEDOUT';
        throw err;
      },
    },
  }));
  const server2 = app2.listen(0);
  t.after(() => new Promise((resolve) => server2.close(resolve)));
  await new Promise((resolve) => server2.once('listening', resolve));
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  const a2 = (await (await fetch(`${base2}/api/proposals/${f2.proposal.proposal_id}/approvals`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()).approval;
  const timeoutKey = `timeout-${f2.suffix}`;
  const timeoutRes = await fetch(`${base2}/api/proposals/${f2.proposal.proposal_id}/checkout`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': timeoutKey },
    body: JSON.stringify({ approval_id: a2.approval_id }),
  });
  assert.equal(timeoutRes.status, 500);
  const stateAfterTimeout = await pool.query('SELECT status FROM approval_states WHERE approval_id=$1', [a2.approval_id]);
  assert.equal(stateAfterTimeout.rows[0].status, 'CONSUMING');
  const retryAfterTimeout = await fetch(`${base2}/api/proposals/${f2.proposal.proposal_id}/checkout`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': timeoutKey },
    body: JSON.stringify({ approval_id: a2.approval_id }),
  });
  assert.equal(retryAfterTimeout.status, 409);
  assert.equal((await retryAfterTimeout.json()).error.code, 'CHECKOUT_IN_PROGRESS');

  // Verify the entire per-user audit chain remains intact across all operations.
  assert.equal((await audit.verifyChain()).ok, true);
});

test('per-user hash-chained audit detects gaps, rejects mutations via trigger, and stays consistent under concurrency', async (t) => {
  const first = await preparePostgresTest(t);
  const second = await preparePostgresTest(t);
  const audit = createAudit(first.database);

  const [eventsA, eventsB] = await Promise.all([
    first.asUser(() => Promise.all(Array.from({ length: 6 }, (_, i) => audit.append({ actor: 'user', event_type: 'TEST_A', payload: { i } })))),
    second.asUser(() => Promise.all(Array.from({ length: 6 }, (_, i) => audit.append({ actor: 'user', event_type: 'TEST_B', payload: { i } })))),
  ]);
  assert.equal(new Set(eventsA.map((e) => e.chain_seq)).size, 6);
  assert.equal(new Set(eventsB.map((e) => e.chain_seq)).size, 6);
  assert.equal(eventsA[0].chain_id, `user:${first.userId}`);
  assert.equal(eventsB[0].chain_id, `user:${second.userId}`);
  assert.equal((await audit.verifyChain()).ok, true);

  // DB append-only trigger prevents ordinary UPDATE and DELETE.
  await assert.rejects(
    first.pool.query("UPDATE audit_events SET payload='\"x\"'::jsonb WHERE id=$1", [eventsA[0].id]),
    (err) => err.code === '55000',
  );
  await assert.rejects(
    first.pool.query('DELETE FROM audit_events WHERE id=$1', [eventsA[0].id]),
    (err) => err.code === '55000',
  );

  // Simulated deletion gap is detected by verifyChain().
  const target = eventsA.find((e) => e.chain_seq === 1);
  const savedTarget = (await first.pool.query('SELECT * FROM audit_events WHERE id=$1', [target.id])).rows[0];
  await first.pool.query('ALTER TABLE audit_events DISABLE TRIGGER trg_audit_events_append_only');
  try {
    try {
      await first.pool.query('DELETE FROM audit_events WHERE id=$1', [target.id]);
      const broken = await audit.verifyChain({ chain_id: target.chain_id });
      assert.equal(broken.ok, false);
      assert.equal(broken.reason, 'SEQUENCE_GAP_OR_REORDER');
    } finally {
      await first.pool.query(
        `INSERT INTO audit_events(
           id, ts, actor, event_type, owner_id, mandate_id, proposal_id,
           payload, prev_hash, hash, chain_id, chain_seq, chain_version
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)`,
        [
          savedTarget.id, savedTarget.ts, savedTarget.actor, savedTarget.event_type,
          savedTarget.owner_id, savedTarget.mandate_id, savedTarget.proposal_id,
          JSON.stringify(savedTarget.payload), savedTarget.prev_hash, savedTarget.hash,
          savedTarget.chain_id, savedTarget.chain_seq, savedTarget.chain_version,
        ],
      );
    }
  } finally {
    await first.pool.query('ALTER TABLE audit_events ENABLE TRIGGER trg_audit_events_append_only');
  }
  assert.equal((await audit.verifyChain()).ok, true);
});

async function paymentFixture(t, expires, guest = false) {
  let buyer = await preparePostgresTest(t);
  let expireGuest;
  let restartGuest;
  if (guest) {
    const { createAuthService, createSessionMiddleware, requireAuth } = await import('../src/auth.js');
    const { runWithUser } = await import('../src/requestContext.js');
    let now = Date.now();
    const auth = createAuthService({ database: buyer.database, clock: () => new Date(now) });
    const session = await auth.startGuest();
    const authenticate = createSessionMiddleware(auth);
    const owner = session.user.user_id;
    buyer = { ...buyer, userId: owner, asUser: callback => runWithUser(owner, callback),
      middleware(req, res, next) {
        req.cookies = { mg_session: session.rawToken };
        authenticate(req, res, error => error ? next(error) : requireAuth(req, res, next));
      } };
    expireGuest = () => { now = Date.parse(session.expiresAt); return auth.resolve(session.rawToken); };
    restartGuest = () => auth.startGuest(session.rawToken, true);
  }
  const { asUser, userId, database, pool } = buyer;
  const audit = createAudit(database);
  const { mandate, proposal, product } = makeFixtureData(new Date(), expires === 'demo');
  if (expires === 'demo') Object.assign(proposal, demoTerms(product));
  if (expires === 'mandate') mandate.expires_at = new Date(Date.now() + 60_000).toISOString();
  await asUser(async () => { await saveMandate(mandate, database); await saveProposal(proposal, database); });
  const amount = { value: (product.price_cents / 100).toFixed(2), currency_code: 'USD' };
  const unit = { invoice_id: proposal.proposal_id, custom_id: proposal.proposal_id,
    amount: { ...amount, breakdown: { item_total: amount } },
    payee: { email_address: testEnv.PAYPAL_BUSINESS_EMAIL },
    items: [{ sku: product.product_id, quantity: '1', unit_amount: amount }] };
  const order = { id: 'order-' + randomUUID(), status: 'APPROVED', purchase_units: [unit] };
  const calls = { create: [], capture: [] };
  let time = Date.now();
  const options = { database, resolveOffer: fixtureOffer, env: testEnv, append: audit.append,
    clock: () => new Date(time), catalogueProducts: () => new Map([[product.product_id, product]]) };
  const provider = {
    async createOrder(input, check) {
      await check();
      calls.create.push(input.idempotency_key);
      return { id: order.id };
    },
    async getOrder() { return structuredClone(order); },
    async captureOrder(id, key, check) {
      await check();
      assert.equal(id, order.id);
      calls.capture.push(key);
      complete();
    },
  };
  function complete() {
    order.status = 'COMPLETED';
    unit.payments = { captures: [{ id: 'cap1', status: 'COMPLETED', amount }] };
  }
  async function connect(auth = buyer, overrides = {}) {
    const app = express();
    app.use(express.json(), auth.middleware, createPaymentsRouter({ ...options, paypal: provider, ...overrides }));
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ code: error.code }));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise(resolve => server.once('listening', resolve));
    return async (action, body = {}) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/proposals/' + proposal.proposal_id + '/' + action,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
  }
  const post = await connect();
  const approve = async () => {
    const result = await post('approvals', expires === 'approval' ? { ttl_seconds: 30 } : {});
    assert.equal(result.status, 201, JSON.stringify(result.body.error));
    return result.body.approval.approval_id;
  };
  const approval_id = await approve();
  const checkout = (send = post, id = approval_id, key = 'first') => send('checkout', { approval_id: id, idempotency_key: key });
  const capture = (send = post) => send('capture', { order_id: order.id });
  const state = async () => (await pool.query('SELECT * FROM checkout_idempotency WHERE owner_id=$1 ORDER BY created_at DESC', [userId])).rows[0];
  return { ...buyer, options, mandate, proposal, product, approval_id, approve, provider, calls, unit, order,
    checkout, capture, complete, connect, state, expireGuest, restartGuest, advance(ms) { time += ms; } };
}

function barrier() {
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  return { wait: arrived.promise, resume: release.resolve, async pause() { arrived.resolve(); await release.promise; } };
}

test('exclusive checkout and capture across independent routers, approval IDs and pending readers', { timeout: 20000 }, async t => {
  const f = await paymentFixture(t);
  const other = await f.connect();
  const secondApproval = await f.approve();
  const orderGate = barrier();
  const captureGate = barrier();
  const { createOrder, captureOrder } = f.provider;
  f.provider.createOrder = async (...args) => { await orderGate.pause(); return createOrder(...args); };
  f.provider.captureOrder = async (...args) => { await captureGate.pause(); return captureOrder(...args); };
  const first = f.checkout();
  await Promise.race([orderGate.wait, first.then(r => assert.fail(JSON.stringify(r)))]);
  try {
    assert.equal((await f.checkout(other)).status, 409);
    assert.equal((await f.checkout(other, secondApproval, 'second')).status, 409);
    assert.equal((await f.state()).order_phase, 'DISPATCHING');
  } finally { orderGate.resume(); }
  assert.equal((await first).status, 201);
  assert.equal((await f.checkout(other)).body.idempotent_replay, true);
  assert.equal(f.calls.create.length, 1);
  const running = f.capture();
  await Promise.race([captureGate.wait, running.then(r => assert.fail(JSON.stringify(r)))]);
  try {
    const competing = await Promise.all(Array.from({ length: 5 }, () => f.capture(other)));
    assert.ok(competing.every(r => r.status === 409 && r.body.status === 'CAPTURE_PENDING'));
    assert.equal((await f.state()).capture_phase, 'DISPATCHING');
    const foreign = await f.connect(await preparePostgresTest(t));
    assert.equal((await f.capture(foreign)).status, 404);
  } finally { captureGate.resume(); }
  assert.equal((await running).status, 200);
  assert.equal((await f.capture(other)).body.capture.id, 'cap1');
  assert.equal((await other('capture', { order_id: 'different' })).status, 409);
  assert.deepEqual(f.calls.capture, ['capture_' + f.proposal.proposal_id]);
  assert.equal((await f.state()).status, 'COMPLETED');
});

test('ambiguous capture survives router restart and reconciles once after evidence and approval expiry', async t => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).status, 201);
  f.provider.captureOrder = async (_, key, check) => {
    await check(); f.calls.capture.push(key);
    throw Object.assign(Error('timeout'), { paymentOutcome: 'ambiguous' });
  };
  assert.equal((await f.capture()).status, 409);
  assert.equal((await f.state()).capture_phase, 'UNKNOWN');
  const restarted = await f.connect();
  f.advance(86400000);
  assert.equal((await f.capture(restarted)).status, 409);
  f.complete();
  const cap = f.unit.payments.captures[0];
  cap.amount = { value: '24.98', currency_code: 'USD' };
  assert.equal((await f.capture(restarted)).status, 409);
  cap.amount = f.unit.amount;
  assert.equal((await f.capture(restarted)).body.status, 'CAPTURED');
  assert.equal((await f.capture()).body.status, 'CAPTURED');
  assert.equal(f.calls.capture.length, 1);
  assert.equal((await f.pool.query("SELECT 1 FROM audit_events WHERE proposal_id=$1 AND event_type='PAYMENT_CAPTURED'",
    [f.proposal.proposal_id])).rowCount, 1);
});

test('owner loss during capture preparation cannot dispatch or release another attempt', async t => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).status, 201);
  const replacement = randomUUID();
  f.provider.captureOrder = async (_, key, check) => {
    await f.pool.query('UPDATE checkout_idempotency SET capture_attempt=$1 WHERE owner_id=$2', [replacement, f.userId]);
    await check();
    f.calls.capture.push(key);
  };
  assert.equal((await f.capture()).status, 409);
  assert.equal((await f.state()).capture_attempt, replacement);
  assert.equal((await f.capture()).status, 409);
  assert.equal(f.calls.capture.length, 0);
});

test('only owned unsent and definitively rejected captures release for retry with the same provider ID', async t => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).status, 201);
  const original = f.provider.captureOrder;
  const keys = [];
  for (const paymentOutcome of ['unsent','rejected']) {
    f.provider.captureOrder = async (_, key) => {
      keys.push(key);
      throw Object.assign(Error(paymentOutcome), { paymentOutcome });
    };
    assert.equal((await f.capture()).status, 500);
    assert.equal((await f.state()).capture_phase, paymentOutcome.toUpperCase());
  }
  f.provider.captureOrder = original;
  assert.equal((await f.capture()).status, 200);
  assert.deepEqual(keys, [f.calls.capture[0], f.calls.capture[0]]);
});

test('payee, item, approval expiry and immutable payment terms fail closed', async t => {
  const f = await paymentFixture(t);
  for (const change of [{ currency: 'EUR' }, { payable_total_cents: 2600 }, { merchant_id: 'other' },
    { items: [{ ...f.proposal.items[0], variant: 'white' }] }, { total_cents: 2000 }]) {
    await f.asUser(() => saveProposal({ ...f.proposal, ...change }, f.database));
    assert.equal((await f.checkout()).status, 409);
  }
  assert.equal(f.calls.create.length, 0);
  await f.asUser(() => saveProposal(f.proposal, f.database));
  assert.equal((await f.checkout()).status, 201);
  const valid = structuredClone(f.unit);
  for (const change of [{ payee: undefined }, { payee: { email_address: 'other@example.invalid' } },
    { items: [] }, { items: [{ ...valid.items[0], variant_id: 'white' }] }, { invoice_id: 'other' }]) {
    Object.assign(f.unit, valid, change);
    assert.equal((await f.capture()).status, 409);
  }
  Object.assign(f.unit, valid);
  f.advance(86400000);
  assert.equal((await f.capture()).status, 409);
  assert.equal(f.calls.capture.length, 0);
});


test('worker exits after capture dispatch, new process reconciles without a second POST', { timeout: 30000 }, async t => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).status, 201);
  const child = fork(new URL('./helpers/interrupted-capture.js', import.meta.url), [], { execArgv: [], timeout: 20000 });
  t.after(() => { if (child.exitCode == null && !child.killed) child.kill(); });
  const sent = [];
  child.on('message', key => sent.push(key));
  const exited = once(child, 'exit');
  child.send({ userId: f.userId, product: f.product, env: testEnv, order: f.order, proposalId: f.proposal.proposal_id });
  assert.equal((await exited)[0], 0);
  assert.deepEqual(sent, ['capture_' + f.proposal.proposal_id]);
  assert.equal((await f.state()).capture_phase, 'DISPATCHING');
  await f.pool.query("UPDATE checkout_idempotency SET updated_at=now()-interval '2 hours' WHERE owner_id=$1", [f.userId]);
  assert.equal((await f.capture()).status, 409);
  f.complete();
  assert.equal((await f.capture()).body.capture.id, 'cap1');
  assert.equal(f.calls.capture.length, 0);
});

test('interruption after order receipt rolls back finalization and recovers by key without creating again', async t => {
  const f = await paymentFixture(t);
  const interrupted = await f.connect(f, { append: async (event, tx) => {
    if (event.event_type === 'ORDER_CREATED') throw Error('interrupted commit');
    return f.options.append(event, tx);
  } });
  assert.equal((await f.checkout(interrupted)).status, 500);
  assert.equal((await f.state()).order_phase, 'RECEIVED');
  assert.equal((await f.asUser(() => getProposal(f.proposal.proposal_id))).status, 'ALLOWED');
  const replay = await f.checkout();
  assert.equal(replay.status, 201);
  assert.equal(replay.body.paypal_order_id, f.order.id);
  assert.equal(f.calls.create.length, 1);
  assert.equal((await f.state()).order_phase, 'CONFIRMED');
  assert.equal((await f.checkout(undefined, f.approval_id, 'new-key')).status, 409);
  assert.equal(f.calls.create.length, 1);
});

test('abandoned checkout releases only the undispatched reservation, invalidating its approval', async t => {
  const f = await paymentFixture(t);
  const service = createApprovalService(f.options);
  const interrupted = await f.connect(f, { approvalService: { ...service, async reserveConsumptionAndIdempotency(args) {
    await service.reserveConsumptionAndIdempotency(args);
    throw Error('worker exited');
  } } });
  assert.equal((await f.checkout(interrupted)).status, 500);
  assert.equal((await f.state()).order_phase, 'RESERVED');
  assert.equal((await f.checkout()).body.error.code, 'CHECKOUT_IN_PROGRESS');
  await f.pool.query("UPDATE checkout_idempotency SET updated_at=now()-interval '2 minutes' WHERE owner_id=$1", [f.userId]);
  assert.equal((await f.checkout()).body.error.code, 'CHECKOUT_INTERRUPTED');
  assert.equal((await f.state()).order_phase, 'UNSENT');
  assert.equal((await service.getApproval(f.approval_id, f.userId)).status, 'INVALIDATED');
  assert.equal((await f.checkout(undefined, f.approval_id, 'retry')).status, 409);
  assert.equal(f.calls.create.length, 0);
  assert.equal((await f.checkout(undefined, await f.approve(), 'fresh')).status, 201);
});

test('revoked approval and unconfirmed payable amount cannot start a provider order', async t => {
  const f = await paymentFixture(t);
  const service = createApprovalService(f.options);
  await f.asUser(() => service.revokeApproval({ approvalId: f.approval_id, userId: f.userId }));
  assert.equal((await f.checkout()).body.error.code, 'APPROVAL_REVOKED');
  await f.asUser(() => saveProposal({ ...f.proposal, payable_charges_known: false }, f.database));
  const fresh = await f.approve();
  assert.equal((await f.checkout(undefined, fresh)).body.error.code, 'PAYMENT_DETAILS_UNCONFIRMED');
  assert.equal(f.calls.create.length, 0);
});

test('lost checkout owner is fenced before provider dispatch', async t => {
  const f = await paymentFixture(t);
  const replacement = randomUUID();
  f.provider.createOrder = async (input, check) => {
    await f.pool.query('UPDATE checkout_idempotency SET idempotency_id=$1 WHERE owner_id=$2', [replacement, f.userId]);
    await check();
    f.calls.create.push(input.idempotency_key);
  };
  assert.equal((await f.checkout()).status, 409);
  assert.equal((await f.state()).idempotency_id, replacement);
  assert.equal((await f.state()).order_phase, 'DISPATCHING');
  assert.equal(f.calls.create.length, 0);
});

test('stale undispatched capture reservation is replaceable, pending without dispatch evidence never is', async t => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).status, 201);
  const previous = randomUUID();
  await f.pool.query("UPDATE checkout_idempotency SET capture_phase='RESERVED',capture_attempt=$1 WHERE owner_id=$2", [previous, f.userId]);
  assert.equal((await f.capture()).status, 409);
  await f.pool.query("UPDATE checkout_idempotency SET updated_at=now()-interval '2 minutes' WHERE owner_id=$1", [f.userId]);
  assert.equal((await f.capture()).status, 200);
  assert.notEqual((await f.state()).capture_attempt, previous);
  assert.equal(f.calls.capture.length, 1);
  const g = await paymentFixture(t);
  assert.equal((await g.checkout()).status, 201);
  await g.asUser(async () => saveProposal({ ...await getProposal(g.proposal.proposal_id), status: 'CAPTURE_PENDING' }));
  assert.equal((await g.capture()).status, 409);
  assert.equal(g.calls.capture.length, 0);
});


test('unknown order creation survives retries with another approval and cannot be timed out into a new order', async t => {
  const f = await paymentFixture(t);
  const alternative = await f.approve();
  f.provider.createOrder = async (input, check) => {
    await check();
    f.calls.create.push(input.idempotency_key);
    throw Object.assign(Error('connection lost'), { paymentOutcome: 'ambiguous' });
  };
  assert.equal((await f.checkout()).status, 500);
  await f.pool.query("UPDATE checkout_idempotency SET updated_at=now()-interval '2 hours' WHERE owner_id=$1", [f.userId]);
  const next = await f.connect();
  assert.equal((await f.checkout(next)).status, 409);
  assert.equal((await f.checkout(next, alternative, 'other')).status, 409);
  assert.equal((await f.state()).order_phase, 'UNKNOWN');
  assert.equal(f.calls.create.length, 1);
});

test('definitive order refusal records failure and prevents approval reuse; implicit key replays success', async t => {
  const f = await paymentFixture(t);
  const original = f.provider.createOrder;
  f.provider.createOrder = async (input, check) => {
    await check();
    f.calls.create.push(input.idempotency_key);
    throw Object.assign(Error('refused'), { paymentOutcome: 'rejected' });
  };
  assert.equal((await f.checkout()).status, 500);
  assert.equal((await f.state()).order_phase, 'REJECTED');
  assert.equal((await f.checkout()).status, 502);
  assert.equal((await f.checkout(undefined, f.approval_id, 'other')).status, 409);
  f.provider.createOrder = original;
  const post = await f.connect();
  const body = { approval_id: await f.approve() };
  assert.equal((await post('checkout', body)).status, 201);
  assert.equal((await post('checkout', body)).body.idempotent_replay, true);
  assert.equal(f.calls.create.length, 2);
  assert.notEqual(f.calls.create[0], f.calls.create[1]);
});

test('freshly changed mandate blocks capture after reservation and before the provider write', async t => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).status, 201);
  f.provider.captureOrder = async (_, key, check) => {
    await f.asUser(() => updateMandateVersioned(f.mandate.mandate_id, { status: 'revoked' },
      { database: f.database, expectedVersion: 1 }));
    try { await check(); }
    catch (error) { throw Object.assign(error, { paymentOutcome: 'unsent' }); }
    f.calls.capture.push(key);
  };
  assert.equal((await f.capture()).status, 409);
  assert.equal(f.calls.capture.length, 0);
  assert.equal((await f.state()).capture_phase, 'UNSENT');
});


// Exercise the actual adapter with an intercepted transport, including the await
// between the final database callback and the adapter's synchronous dispatch.
for (const operation of ['checkout', 'capture']) {
  for (const expires of ['evidence', 'approval', 'mandate']) {
    for (const stage of ['resolution', 'commit', 'token', 'preparation', 'fresh']) {
      test(operation + ' deadline: ' + expires + ' during ' + stage, async t => {
        const f = await paymentFixture(t, expires);
        if (operation === 'capture') assert.equal((await f.checkout()).status, 201);
        const approval = await createApprovalService(f.options).getApproval(f.approval_id, f.userId);
        const end = {
          evidence: Date.parse(f.product.trust_evidence.website_evidence.listing_observed_at_utc) + 900_000,
          approval: Date.parse(approval.expires_at),
          mandate: Date.parse(f.mandate.expires_at),
        }[expires];
        let now = end - 1;
        let final = false;
        let moved = false;
        let posts = 0;
        let tokens = 0;
        function advance(at) {
          if (stage === at) { moved = true; now = end; }
        }
        const database = {
          ...f.database,
          async transaction(fn) {
            const value = await f.database.transaction(fn);
            if (final) advance('commit');
            return value;
          },
        };
        const resolveOffer = async (product, executor) => {
          const result = await fixtureOffer(product);
          if (final && executor !== database && !executor.pool) advance('resolution');
          return result;
        };
        for (const [name, value] of Object.entries({ PAYPAL_SANDBOX_ENABLED: 'true', PAYPAL_BASE_URL: 'https://api-m.sandbox.paypal.com',
          PAYPAL_CLIENT_ID: 'fixture', PAYPAL_CLIENT_SECRET: 'fixture' })) {
          const previous = process.env[name];
          process.env[name] = value;
          t.after(() => { if (previous == null) delete process.env[name]; else process.env[name] = previous; });
        }
        const local = globalThis.fetch;
        t.mock.method(globalThis, 'fetch', async (url, init) => {
          if (String(url).startsWith('http://127.0.0.1:')) return local(url, init);
          assert.equal(new URL(url).hostname, 'api-m.sandbox.paypal.com');
          assert.equal(init.method, 'POST');
          if (String(url).endsWith('/v1/oauth2/token')) {
            tokens++;
            advance('token');
            return Response.json({ access_token: 'fixture', expires_in: 3600 });
          }
          posts++;
          if (operation === 'capture') f.complete();
          return Response.json({ id: f.order.id, status: operation === 'capture' ? 'COMPLETED' : 'CREATED' });
        });
        const adapter = await import('../src/paypal/client.js?deadline=' + randomUUID());
        const wrap = check => async () => {
          final = true;
          const guard = await check();
          advance('preparation');
          return guard;
        };
        const send = await f.connect(f, {
          storage: { ...storage, db: database }, resolveOffer, clock: () => new Date(now),
          paypal: { getOrder: f.provider.getOrder,
            createOrder: (input, check) => adapter.createOrder(input, wrap(check)),
            captureOrder: (id, key, check) => adapter.captureOrder(id, key, wrap(check)) },
        });
        const result = await f[operation](send);
        assert.equal(tokens, 1);
        assert.equal(moved, stage !== 'fresh');
        assert.equal(posts, stage === 'fresh' ? 1 : 0);
        if (stage === 'fresh') {
          assert.equal(result.status, operation === 'checkout' ? 201 : 200);
        } else {
          assert.equal(result.status, 409);
          assert.equal(result.body.error.code, 'PAYMENT_AUTHORIZATION_EXPIRED');
          const state = await f.state();
          assert.equal(operation === 'capture' ? state.capture_phase : state.order_phase, 'UNSENT');
          const saved = await f.asUser(() => getProposal(f.proposal.proposal_id));
          assert.equal(saved.status, operation === 'capture' ? 'ORDER_CREATED' : 'ALLOWED');
        }
      });
    }
  }
}

for (const outcome of ['COMPLETED', 'DECLINED']) {
  test('controlled Sandbox checkout and verified webhook reconciliation ' + outcome, async t => {
    const f = await paymentFixture(t, 'demo');
    const env = { ...testEnv, PAYPAL_SANDBOX_ENABLED: 'true', APP_BASE_URL: 'http://localhost:3000',
      PAYPAL_WEBHOOK_ID: 'fixture', PAYPAL_CLIENT_ID: 'fixture', PAYPAL_CLIENT_SECRET: 'fixture',
      PAYPAL_BASE_URL: 'https://api-m.sandbox.paypal.com' };
    for (const [key, value] of Object.entries(env)) {
      const before = process.env[key];
      process.env[key] = value;
      t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    }
    const send = await f.connect(f, { paypal: undefined, env });
    const local = globalThis.fetch;
    const cap = { id: randomUUID(), status: 'PENDING', amount: f.unit.amount,
      supplementary_data: { related_ids: { order_id: f.order.id } } };
    const refundId = randomUUID();
    let creates = 0, captures = 0, verified = 'SUCCESS';
    f.order.intent = 'CAPTURE';
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (String(url).startsWith('http://127.0.0.1:')) return local(url, options);
      const { origin, pathname } = new URL(url);
      assert.equal(origin, env.PAYPAL_BASE_URL);
      assert.equal(options.redirect, 'error');
      if (pathname.endsWith('/token')) return Response.json({ access_token: 'offline', expires_in: 3600 });
      if (pathname.endsWith('/verify-webhook-signature')) {
        const check = JSON.parse(options.body);
        assert.equal(check.webhook_id, env.PAYPAL_WEBHOOK_ID);
        assert.ok(check.webhook_event.id);
        assert.equal(check.transmission_id, 'delivery');
        return Response.json({ verification_status: verified });
      }
      if (options.method === 'GET') {
        if (pathname === '/v2/payments/refunds/' + refundId) return Response.json({ id: refundId, status: 'COMPLETED',
          amount: usd('14.99'), supplementary_data: { related_ids: { capture_id: cap.id } } });
        if (pathname.endsWith('/' + cap.id)) return Response.json(cap);
        assert.ok(pathname.endsWith('/' + f.order.id));
        return Response.json(f.order);
      }
      assert.ok(options.headers['PayPal-Request-Id']);
      if (pathname.endsWith('/orders')) {
        creates++;
        const body = JSON.parse(options.body);
        assert.match(body.payment_source.paypal.experience_context.return_url, /payment=return/);
        assert.equal(body.purchase_units[0].amount.breakdown.shipping.value, '0.00');
        assert.equal(body.purchase_units[0].amount.breakdown.tax_total.value, '0.00');
        assert.equal(body.purchase_units[0].amount.value, '14.99');
        assert.equal(body.purchase_units[0].payee.email_address, env.PAYPAL_BUSINESS_EMAIL);
        return Response.json({ id: f.order.id, status: 'CREATED', links: [
          { rel: 'payer-action', href: 'https://www.sandbox.paypal.com/checkoutnow?token=' + f.order.id }] });
      }
      assert.ok(pathname.endsWith('/capture'));
      captures++;
      f.order.status = 'COMPLETED';
      f.unit.payments = { captures: [cap] };
      return Response.json(f.order);
    });
    assert.equal((await send('payment-status')).body.status, 'READY');
    const created = await f.checkout(send);
    assert.equal(created.status, 201, created.body.error?.code);
    assert.equal((await f.checkout(send)).body.idempotent_replay, true);
    assert.equal((await send('payment-status')).body.status, 'APPROVED');
    assert.equal((await f.capture(send)).body.status, 'PENDING');
    assert.equal((await f.capture(send)).body.status, 'PENDING');
    const app = express();
    app.post('/api/paypal/webhook', express.json(), paypalWebhook);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const notify = event => local('http://127.0.0.1:' + server.address().port + '/api/paypal/webhook', {
      method: 'POST', headers: { 'content-type': 'application/json', 'paypal-auth-algo': 'SHA256withRSA',
        'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
        'paypal-transmission-id': 'delivery', 'paypal-transmission-sig': 'fixture',
        'paypal-transmission-time': new Date().toISOString() }, body: JSON.stringify(event),
    }).then(r => r.status);
    cap.status = outcome;
    const event = { id: randomUUID(), event_type: 'PAYMENT.CAPTURE.' + outcome, resource: cap };
    verified = 'FAILURE';
    assert.equal(await notify(event), 403);
    verified = 'SUCCESS';
    assert.equal(await notify({ ...event, resource: { ...cap, id: 'other' } }), 409);
    assert.deepEqual(await Promise.all([notify(event), notify(event)]), [204,204]);
    assert.equal(await notify({ ...event, id: randomUUID(), event_type: 'PAYMENT.CAPTURE.PENDING',
      resource: { ...cap, status: 'PENDING' } }), 204);
    assert.equal((await f.state()).provider_state, outcome === 'COMPLETED' ? outcome : 'FAILED');
    assert.equal((await f.state()).provider_capture_id, cap.id);
    assert.equal((await f.pool.query('SELECT 1 FROM paypal_webhook_events WHERE event_id=$1', [event.id])).rowCount, 1);
    assert.equal((await f.state()).status, outcome === 'COMPLETED' ? 'COMPLETED' : 'ORDER_CREATED');
    if (outcome === 'COMPLETED') {
      cap.status = 'REFUNDED';
      assert.equal(await notify({ id: randomUUID(), event_type: 'PAYMENT.CAPTURE.REFUNDED',
        resource: { id: refundId, supplementary_data: { related_ids: { capture_id: cap.id } } } }), 204);
      assert.equal((await f.state()).provider_state, 'REFUNDED');
      cap.status = 'COMPLETED';
      assert.equal(await notify({ ...event, id: randomUUID() }), 204);
      assert.equal((await f.state()).provider_state, 'REFUNDED');
    }
    assert.deepEqual([creates, captures], [1,1]);
  });
}

const usd = value => ({ currency_code: 'USD', value });
const breakdown = () => ({ item_total: usd('14.99'), shipping: usd('0.00'), tax_total: usd('0.00') });
async function controlled(t, guest) {
  const f = await paymentFixture(t, 'demo', guest);
  f.order.intent = 'CAPTURE';
  f.unit.amount = { ...usd('14.99'), breakdown: breakdown() };
  assert.equal((await f.checkout()).status, 201);
  return f;
}

test('007A rejects compensating shipping and discount before capture', async t => {
  const f = await controlled(t);
  Object.assign(f.unit.amount.breakdown, { shipping: usd('1.00'), discount: usd('1.00') });
  const result = await f.capture();
  assert.deepEqual([result.status, f.calls.capture.length], [409, 0]);
  f.unit.amount.breakdown = { item_total: usd('14.99') };
  assert.equal((await f.capture()).status, 200);
  assert.equal(f.calls.capture.length, 1);
});

async function interruptedDemo(t, guest) {
  const f = await controlled(t, guest);
  const send = await f.connect(f, { paypal: { ...f.provider, async captureOrder(id, key, check) {
    await check();
    f.calls.capture.push(key);
    throw Error('response interrupted');
  } } });
  assert.equal((await f.capture(send)).body.status, 'CAPTURE_PENDING');
  f.order.status = 'COMPLETED';
  const cap = { id: randomUUID(), amount: usd('14.99'), status: 'COMPLETED',
    supplementary_data: { related_ids: { order_id: f.order.id } } };
  f.unit.payments = { captures: [cap] };
  const refunds = new Map();
  const paypal = { verifyWebhook: async () => true, getOrder: f.provider.getOrder,
    getCapture: async () => structuredClone(cap), getRefund: async id => structuredClone(refunds.get(id)) };
  const env = { ...testEnv, PAYPAL_SANDBOX_ENABLED: 'true', APP_BASE_URL: 'http://localhost:3000',
    PAYPAL_WEBHOOK_ID: 'fixture', PAYPAL_CLIENT_ID: 'fixture', PAYPAL_CLIENT_SECRET: 'fixture' };
  function notify(event, database = f.database, append = createAudit(database).append) {
    const handler = webhook({ database, paypal, env, append,
      attempts: paymentAttempts({ ...f.options, database, append, env }) });
    const headers = { 'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
      'paypal-auth-algo': 'SHA256withRSA', 'paypal-transmission-id': 'delivery',
      'paypal-transmission-sig': 'fixture', 'paypal-transmission-time': new Date().toISOString() };
    return handler({ body: event, get: key => headers[key] }, { sendStatus: status => status });
  }
  function refund(value, status = 'COMPLETED') {
    const resource = { id: randomUUID(), amount: usd(value), status,
      links: [{ rel: 'up', href: 'https://api-m.sandbox.paypal.com/v2/payments/captures/' + cap.id }] };
    refunds.set(resource.id, resource);
    return { id: randomUUID(), event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: structuredClone(resource) };
  }
  const completion = { id: randomUUID(), event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: structuredClone(cap) };
  const saved = () => f.asUser(() => getProposal(f.proposal.proposal_id));
  return { ...f, cap, refunds, paypal, notify, refund, completion, saved };
}

test('007A refund first closes the original capture and cannot be undone by delayed completion', async t => {
  const f = await interruptedDemo(t);
  f.cap.status = 'REFUNDED';
  const refund = f.refund('14.99');
  assert.equal(await f.notify(refund), 204);
  const row = await f.state();
  assert.deepEqual([row.provider_state, row.status, row.capture_phase, (await f.saved()).status],
    ['REFUNDED', 'COMPLETED', 'CONFIRMED', 'CAPTURED']);
  f.cap.status = 'COMPLETED';
  assert.equal(await f.notify(f.completion), 204);
  assert.equal((await f.state()).provider_state, 'REFUNDED');
  assert.equal(f.calls.capture.length, 1);
});

test('007A non-owner login processes and deduplicates webhooks atomically', {
  skip: process.env.MG_TEST_PAYMENT_ROLES !== '1',
}, async t => {
  const target = new URL(process.env.DATABASE_URL);
  assert.ok(target.host === '127.0.0.1:55439' && target.pathname === '/mandateguard_test_005b');
  const schema = target.searchParams.get('options').split('=')[1];
  assert.match(schema, /^mg_test_[a-f0-9]{32}$/);
  const f = await interruptedDemo(t);
  let grants = (await readFile(new URL('../../scripts/registry-grants.sql', import.meta.url), 'utf8'))
    .replaceAll(':"schema"', schema);
  for (const kind of ['runtime','writer']) {
    const role = process.env['TEST_' + kind + '_USER'];
    assert.ok(new RegExp('^mg_' + kind + '_[a-f0-9]{32}$').test(role));
    grants = grants.replaceAll(':"' + kind + '"', role);
  }
  target.username = process.env.TEST_runtime_USER;
  target.password = process.env.TEST_runtime_PASSWORD;
  const runtime = storage.createDatabase(storage.createPool({ connectionString: target.href }));
  t.after(() => runtime.close());
  await f.database.query(grants);
  const who = (await runtime.query("SELECT session_user, has_schema_privilege(current_schema(),'CREATE') AS ddl")).rows[0];
  assert.ok(who.session_user === process.env.TEST_runtime_USER && !who.ddl);
  for (const sql of ['SELECT * FROM website_registry','SELECT * FROM seller_registry',
    'SELECT * FROM schema_migrations','SELECT processed_at FROM paypal_webhook_events',
    'UPDATE paypal_webhook_events SET event_id=event_id WHERE false','DELETE FROM paypal_webhook_events WHERE false',
    'UPDATE audit_events SET actor=actor WHERE false','ALTER TABLE paypal_webhook_events ADD COLUMN forbidden int']) {
    await assert.rejects(runtime.query(sql), { code: '42501' });
  }
  await runtime.query('SELECT 1 FROM paypal_webhook_events WHERE event_id=$1', [f.completion.id]);
  const audit = createAudit(runtime);
  assert.equal(await f.notify(f.completion, runtime, async (entry, tx) => {
    await audit.append(entry, tx);
    throw Error('rollback after append');
  }), 503);
  assert.equal((await f.state()).capture_phase, 'UNKNOWN');
  assert.equal((await runtime.query('SELECT 1 FROM paypal_webhook_events WHERE event_id=$1', [f.completion.id])).rowCount, 0);
  assert.equal(await f.notify(f.completion, runtime), 204);
  assert.equal(await f.notify(f.completion, runtime), 204);
  assert.equal((await f.state()).capture_phase, 'CONFIRMED');
  assert.equal((await runtime.query("SELECT 1 FROM audit_events WHERE proposal_id=$1 AND event_type='PAYMENT_CAPTURED'",
    [f.proposal.proposal_id])).rowCount, 1);
  f.cap.status = 'PARTIALLY_REFUNDED';
  const refund = f.refund('2.99');
  assert.equal(await f.notify(refund, runtime), 204);
  assert.equal(await f.notify(refund, runtime), 204);
  assert.equal(Number((await f.state()).refunded_cents), 299);
});

test('007A pending and multiple partial refunds bind amounts once, even across retries', async t => {
  const f = await interruptedDemo(t);
  const first = f.refund('4.99','PENDING');
  const second = f.refund('10.00');
  assert.equal(await f.notify(first), 503);
  assert.equal(Number((await f.state()).refunded_cents), 0);
  assert.equal((await f.state()).reconciliation_pending.length, 1);
  f.refunds.get(first.resource.id).status = 'COMPLETED';
  f.cap.status = 'PARTIALLY_REFUNDED';
  assert.equal(await f.notify(first), 204);
  assert.equal(await f.notify(first), 204);
  assert.equal(await f.notify({ ...first, id: randomUUID() }), 204);
  const partial = await f.state();
  assert.deepEqual([partial.provider_state, Number(partial.refunded_cents), partial.reconciliation_pending.length],
    ['PARTIALLY_REFUNDED', 499, 0]);
  const wrong = f.refund('1.00');
  f.refunds.get(wrong.resource.id).amount.currency_code = 'EUR';
  assert.equal(await f.notify(wrong), 409);
  f.refunds.get(wrong.resource.id).amount = usd('1.00');
  f.refunds.get(wrong.resource.id).links[0].href += 'other';
  assert.equal(await f.notify(wrong), 409);
  f.cap.status = 'REFUNDED';
  assert.equal(await f.notify(second), 204);
  assert.equal((await f.saved()).refunded_cents, 1499);
  assert.equal((await f.pool.query('SELECT 1 FROM paypal_refunds WHERE capture_id=$1', [f.cap.id])).rowCount, 2);
  assert.equal(f.calls.capture.length, 1);
});

test('007A missing evidence retries without final deduplication, then reversal survives delayed completion', async t => {
  const f = await interruptedDemo(t);
  const read = f.paypal.getCapture;
  f.paypal.getCapture = async () => { throw Error('offline'); };
  assert.equal(await f.notify(f.completion), 503);
  assert.deepEqual((await f.state()).reconciliation_pending, ['capture']);
  f.paypal.getCapture = read;
  assert.equal(await f.notify(f.completion), 204);
  assert.deepEqual((await f.state()).reconciliation_pending, []);
  f.cap.status = 'REFUNDED';
  assert.equal(await f.notify({ ...f.completion, id: randomUUID(), event_type: 'PAYMENT.CAPTURE.REVERSED' }), 204);
  f.cap.status = 'COMPLETED';
  assert.equal(await f.notify({ ...f.completion, id: randomUUID() }), 204);
  assert.equal((await f.saved()).payment_status, 'REVERSED');
  assert.equal((await f.state()).provider_state, 'REVERSED');
  assert.equal(f.calls.capture.length, 1);
});

test('007A completed provider movement with altered financial terms is recorded for review', async t => {
  const f = await interruptedDemo(t);
  delete f.completion.resource.amount;
  delete f.unit.amount.breakdown;
  assert.equal(await f.notify(f.completion), 503);
  f.unit.amount.breakdown = { ...breakdown(), handling: usd('0.50'), discount: usd('0.50') };
  assert.equal(await f.notify(f.completion), 204);
  const row = await f.state();
  assert.deepEqual([row.provider_state,row.capture_phase,row.financial_discrepancy.amount.breakdown.handling.value],
    ['COMPLETED','CONFIRMED','0.50']);
  assert.equal((await f.saved()).status, 'PAYMENT_REVIEW');
  assert.equal((await f.pool.query("SELECT 1 FROM audit_events WHERE proposal_id=$1 AND event_type='PAYMENT_CAPTURED'",
    [f.proposal.proposal_id])).rowCount, 0);
  assert.equal(f.calls.capture.length, 1);
});

test('guest approval and checkout retain webhook reconciliation after session expiry', async t => {
  const f = await interruptedDemo(t, true);
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.capture.length, 1);
  assert.equal(await f.expireGuest(), null);
  await assert.rejects(f.restartGuest(), { code: 'PAYMENT_PENDING' });
  assert.equal((await f.capture()).status, 401);
  assert.equal(await f.notify(f.completion), 204);
  assert.equal((await f.saved()).status, 'CAPTURED');
  assert.equal(f.calls.capture.length, 1);
  assert.equal((await f.state()).capture_phase, 'CONFIRMED');
});
