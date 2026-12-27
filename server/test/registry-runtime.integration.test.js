import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { runWithUser } from '../src/requestContext.js';
import express from 'express';
import { preparePostgresTest, jsonRequest } from './helpers/postgres.js';
import { saveMandate, getProposal } from '../src/db.js';
import { createRegistryAdmin } from '../src/db/trustRegistryRepository.js';
import { resolveOffer } from '../src/policy/registry.js';
import { inventory } from '../src/catalogue/demo.js';
import { createV1Router } from '../src/routes/v1.js';
import { createPaymentsRouter } from '../src/routes/payments.js';
import { createApprovalService, evaluateProposalConditions } from '../src/approvals/service.js';
import { runProtected, setAgentRunDependenciesForTests } from '../src/agent/run.js';
import { getAgentRun, startAgentRun, setRunDependenciesForTests } from '../src/agent/streaming.js';

const proof = () => {
  const observed_at = new Date(Date.now() - 1000).toISOString();
  const expires_at = new Date(Date.now() + 3600000).toISOString();
  return { scope: 'demo', observed_at, verified_at: observed_at, review_at: expires_at, expires_at,
    verification_source: 'controlled catalogue', evidence_ref: 'test', evidence_hash: 'a'.repeat(64), source_class: 'owner_registry' };
};

test('registered inventory, profile, both agents, approval and platform-wide invalidation', async t => {
  const a = await preparePostgresTest(t);
  const b = await preparePostgresTest(t);
  const admin = createRegistryAdmin(a.database, () => 'reviewer');
  const [mouse] = inventory();
  const domains = process.env.DEMO_STORE_DOMAINS;
  process.env.DEMO_STORE_DOMAINS = mouse.domain;
  t.after(() => { if (domains == null) delete process.env.DEMO_STORE_DOMAINS; else process.env.DEMO_STORE_DOMAINS = domains; });
  const catalogueProducts = () => new Map(inventory().map(p => [p.product_id, p]));
  const getProduct = id => catalogueProducts().get(id);
  assert.equal(await resolveOffer(mouse), null);
  await admin.create('website', 'demo-site', { ...proof(), host: mouse.domain, operator_id: 'demo:store', listing_type: 'direct_retailer' });
  const seller = { ...proof(), provider: mouse.provider, provider_seller_id: mouse.provider_seller_id,
    seller_id: 'demo:store', website_key: 'demo-site', website_version: 1 };
  await admin.create('seller', 'demo-store', seller);
  for (const p of inventory()) assert.equal((await resolveOffer(p)).seller_id, 'demo:store');
  for (const field of ['domain', 'provider', 'provider_seller_id', 'listing_id', 'variant_id', 'price_cents', 'url']) {
    assert.equal(await resolveOffer({ ...mouse, [field]: 'different' }), null, field);
  }
  const task = { mandate_id: 'demo-task', kind: 'task', item_category: 'mouse', item_query: 'mouse',
    status: 'active', version: 1, currency: 'USD', quantity_max: 1, max_unit_price_cents: 2000,
    max_total_cents: 2000, allowed_merchant_ids: ['demo:store'], allowed_domains: [mouse.domain],
    allow_addons: false, allow_bundles: false, require_first_party: true, expires_at: '2099-01-01T00:00:00.000Z' };
  const profile = { ...task, mandate_id: 'demo-standing', kind: 'profile', item_category: null, item_query: null };
  await a.asUser(async () => {
    await saveMandate(task);
    await saveMandate(profile);
  });
  const app = express();
  app.use(express.json(), a.middleware);
  app.use('/v1', createV1Router({ getProduct }));
  app.use('/api', createPaymentsRouter({ catalogueProducts }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = (path, body) => fetch('http://127.0.0.1:' + server.address().port + path, jsonRequest(body));
  const observation = { observation_id: mouse.product_id, source: 'curated', url: mouse.url, domain: mouse.domain,
    title: 'Forged', price_cents: 1, currency: 'USD', seller: 'Forged', sold_by_merchant: false,
    availability: 'unknown', image_url: null, category_hint: 'other', bundle_signal: true, hidden_text_found: false,
    text: 'Forged', captured_at: new Date().toISOString(), content_hash: 'b'.repeat(64) };
  const result = await (await post('/v1/evaluate', { profile_id: profile.mandate_id, observation, alternatives: false })).json();
  assert.equal(result.decision, 'ALLOW', JSON.stringify(result.reasons ?? result.error));
  assert.equal(result.observation.price_cents, mouse.price_cents);
  const select = () => post('/v1/proposals', { evaluation_id: result.evaluation_id });
  assert.equal((await select()).status, 200);
  t.after(setAgentRunDependenciesForTests({ getProducts: () => [mouse] }));
  t.after(setRunDependenciesForTests({ searchProducts: async () => [mouse], naiveChooseWithStatus: async () => ({ ok: false }) }));
  const env = { APPROVAL_HMAC_SECRET: randomBytes(32).toString('hex'), APPROVAL_HMAC_KEY_ID: 'test' };
  const service = createApprovalService({ catalogueProducts, env });
  const proposal = await a.asUser(async () => {
    const run = await startAgentRun(task.mandate_id);
    await t.waitFor(() => assert.notEqual(getAgentRun(run).status, 'running'));
    assert.ok(getAgentRun(run).proposal, JSON.stringify(getAgentRun(run).candidates?.[0]?.reasons));
    const ordinary = await runProtected({ mandate: task });
    assert.ok(ordinary.proposal, JSON.stringify(ordinary.candidates[0].reasons));
    const over = await runProtected({ mandate: { ...task, max_unit_price_cents: 1000 } });
    assert.equal(over.candidates[0].decision, 'BLOCK');
    assert.equal(over.proposal, null);
    return ordinary.proposal;
  });
  const proposalId = proposal.proposal_id;
  assert.equal(await b.asUser(() => getProposal(proposalId)), null);
  const approval = await a.asUser(() => service.createApproval({ proposalId, userId: a.userId }));
  const revalidate = () => a.asUser(() => service.revalidateApproval({ approvalId: approval.approval_id, proposalId, userId: a.userId }));
  await revalidate();
  const checkout = await post('/api/proposals/' + proposalId + '/checkout', { approval_id: approval.approval_id });
  assert.equal((await checkout.json()).error.code, 'SANDBOX_DISABLED');
  const saved = proposal.evidence.purchase_evidence[mouse.product_id];
  const later = new Date(Date.parse(saved.observed_at) + 900000);
  const expired = await a.asUser(() => evaluateProposalConditions({ proposal, mandate: task, catalogueProducts, now: later }));
  assert.equal(expired.decision, 'BLOCK');
  assert.equal((await resolveOffer(mouse, a.database, saved)).observed_at, saved.observed_at);
  // A site renewal after the order adapter obtains credentials must stop dispatch.
  let attempted = false;
  let dispatched = false;
  app.use('/probe', createPaymentsRouter({ catalogueProducts, requireApproval: false,
    paypal: { async createOrder(_order, beforeDispatch) {
      attempted = true;
      // The platform action runs outside the buyer's request context.
      await renew();
      await beforeDispatch();
      dispatched = true;
    } } }));
  const renew = () => runWithUser(null, () => admin.renew('website', 'demo-site', 1, proof()));
  const response = await post('/probe/proposals/' + proposalId + '/checkout', {});
  assert.equal(response.status, 409, await response.text());
  assert.equal(attempted, true);
  assert.equal(dispatched, false);
  assert.equal(await resolveOffer(mouse), null);
  await admin.renew('seller', 'demo-store', 1, { ...proof(), website_version: 2 });
  assert.equal((await resolveOffer(mouse)).website_registry_version, 2);
  assert.equal(await resolveOffer(mouse, a.database, saved), null);
  await assert.rejects(revalidate(), { code: 'POLICY_REJECTED' });
  assert.equal((await select()).status, 409);
  await admin.revoke('seller', 'demo-store', 2, proof());
  for (const user of [a, b]) assert.equal(await user.asUser(() => resolveOffer(mouse)), null);
});
