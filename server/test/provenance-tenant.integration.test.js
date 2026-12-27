import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { preparePostgresTest } from './helpers/postgres.js';
import { migrate } from '../src/migratePostgres.js';
import { createAudit } from '../src/audit.js';
import { saveProposal, saveMandate, getProposal } from '../src/db.js';
import { createRegistryAdmin, resolveRegistry } from '../src/db/trustRegistryRepository.js';

before(() => {
  const target = new URL(process.env.DATABASE_URL);
  assert.match(target.searchParams.get('options') ?? '', /^-c search_path=mg_test_[a-f0-9]{32}$/,
    'Use the isolated PostgreSQL integration runner');
});

const proof = (age = 60_000, lifetime = 3600_000) => {
  const verified = Date.now() - age;
  const at = offset => new Date(verified + offset).toISOString();
  return { evidence_ref: 'private/' + randomUUID(), evidence_hash: 'a'.repeat(64),
    source_class: 'owner_registry', verification_source: 'manual review', observed_at: at(-1000),
    verified_at: at(0), review_at: at(lifetime), expires_at: at(lifetime) };
};

async function fixture(t) {
  const context = await preparePostgresTest(t);
  const id = randomUUID();
  const key = 'website-' + id;
  const sellerKey = 'seller-' + id;
  const site = { scope: 'external', host: id + '.example.com', operator_id: 'merchant-' + id,
    listing_type: 'direct_retailer', ...proof() };
  const seller = { scope: site.scope, website_key: key, website_version: 1, seller_id: site.operator_id,
    provider: 'shopify', provider_seller_id: 'gid://shopify/Shop/' + id, ...proof() };
  const lookup = { scope: site.scope, host: site.host, provider: seller.provider, provider_seller_id: seller.provider_seller_id };
  const admin = createRegistryAdmin(context.database, () => 'platform-reviewer');
  const resolve = () => resolveRegistry(context.database, lookup);
  const create = async () => {
    await admin.create('website', key, site);
    await admin.create('seller', sellerKey, seller);
  };
  return { ...context, key, sellerKey, site, seller, lookup, admin, create, resolve };
}

async function freshProof(pool) {
  const { rows } = await pool.query('SELECT clock_timestamp() AS observed');
  const stamp = rows[0].observed.toISOString();
  return { ...proof(), observed_at: stamp, verified_at: stamp };
}

test('0006 is repeatable and registry history links to the platform audit chain', async t => {
  const f = await fixture(t);
  await f.create();
  await migrate(f.pool);
  assert.equal((await f.resolve()).seller_registry_version, 1);
  const original = await f.admin.read('website', f.key, 1);
  const event = (await f.pool.query('SELECT * FROM audit_events WHERE id=$1', [original.audit_id])).rows[0];
  assert.equal(event.owner_id, null);
  assert.equal(event.chain_id, 'system');
  assert.equal(event.payload.record.evidence_ref, f.site.evidence_ref);
  assert.equal((await createAudit(f.database).verifyChain({ chain_id: 'system' })).ok, true);
  for (const name of ['website_registry', 'seller_registry']) {
    for (const sql of ['UPDATE ' + name + ' SET version = version', 'DELETE FROM ' + name]) {
      await assert.rejects(f.pool.query(sql), { code: '55000' });
    }
  }
});

test('platform authorization and private evidence are isolated from workspace owners', async t => {
  const f = await fixture(t);
  const denied = createRegistryAdmin(f.database, () => null);
  await assert.rejects(denied.create('website', f.key, f.site), /authority/);
  await f.create();
  await f.asUser(async () => {
    await assert.rejects(f.admin.read('website', f.key), /authority/);
    await assert.rejects(f.admin.revoke('seller', f.sellerKey, 1, proof()), /authority/);
    const publicRow = await f.resolve();
    assert.ok(!('evidence_ref' in publicRow) && !('authority' in publicRow));
    assert.ok(!(await createAudit(f.database).list()).some(event => event.chain_id === 'system'));
  });
});

test('competing initial and later versions serialize, including audit writes', async t => {
  const f = await fixture(t);
  for (const write of [() => f.admin.create('website', f.key, f.site),
    () => f.admin.renew('website', f.key, 1, proof())]) {
    const results = await Promise.allSettled([write(), write()]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(results.find(r => r.status === 'rejected').reason.code, 'REGISTRY_CONFLICT');
  }
  assert.equal((await f.admin.read('website', f.key)).version, 2);
  assert.equal((await f.pool.query("SELECT id FROM audit_events WHERE payload #>> '{record,registry_key}'=$1", [f.key])).rowCount, 2);
});

test('invalid identities, dates, hashes and seller bindings roll back their audit events', async t => {
  const f = await fixture(t);
  for (const invalid of [{ host: 'EXAMPLE.com' }, { host: '127.0.0.1' }, { host: 'bad..example.com' },
    { evidence_hash: 'bad' }, { authority: 'ignored', verification_source: '  ' }, { source_class: 'model_output' },
    { verified_at: 'infinity' }, { operator_id: 'store:example' }, { operator_id: ' ' },
    proof(-60000), proof(60000, 31 * 86400000)]) {
    await assert.rejects(f.admin.create('website', f.key, { ...f.site, ...invalid }));
  }
  for (const bad of [null, 12, '', ' \t ']) await assert.rejects(f.admin.create('website', bad, f.site));
  assert.equal((await f.pool.query("SELECT id FROM audit_events WHERE payload #>> '{record,registry_key}'=$1", [f.key])).rowCount, 0);
  await f.admin.create('website', f.key, f.site);
  for (const invalid of [{ website_version: 2 }, { scope: 'demo' }, { seller_id: 'other' }, { website_key: 'missing' },
    { provider_seller_id: ' ' }, { provider: '' }, proof(60000, 8 * 86400000)]) {
    await assert.rejects(f.admin.create('seller', f.sellerKey, { ...f.seller, ...invalid }));
  }
  assert.equal(await f.admin.read('seller', f.sellerKey), null);
  await assert.rejects(f.admin.renew('website', f.key, 1, { ...proof(), host: 'changed.example.com' }));
  await assert.rejects(f.admin.renew('website', f.key, 1, { ...proof(), operator_id: 'changed' }));
  assert.equal((await f.admin.read('website', f.key)).version, 1);
  await assert.rejects(f.admin.create('website', randomUUID(), f.site), { code: '23505' });
  await assert.rejects(f.admin.create('seller', f.sellerKey, { ...f.seller, website_key: f.sellerKey }));
});

test('a registry row cannot borrow an audit event from a different record', async t => {
  const f = await fixture(t);
  await f.create();
  await assert.rejects(f.pool.query(`INSERT INTO website_registry
    SELECT (jsonb_populate_record(NULL::website_registry, to_jsonb(w) ||
      jsonb_build_object('registry_key', 'another-key', 'host', 'other.example.com'))).*
    FROM website_registry w WHERE registry_key=$1`, [f.key]), /Missing corresponding platform audit/);
});

test('website renewal requires an explicit seller binding and revocation applies to every tenant', async t => {
  const f = await fixture(t);
  const other = await preparePostgresTest(t);
  await f.create();
  await f.admin.renew('website', f.key, 1, proof());
  assert.equal(await f.resolve(), null);
  await assert.rejects(f.admin.renew('seller', f.sellerKey, 1, { ...proof(), website_version: 1 }));
  await f.admin.renew('seller', f.sellerKey, 1, { ...proof(), website_version: 2 });
  for (const tenant of [f, other]) assert.equal((await tenant.asUser(f.resolve)).seller_registry_version, 2);
  await f.admin.revoke('website', f.key, 2, proof());
  for (const tenant of [f, other]) assert.equal(await tenant.asUser(f.resolve), null);
  assert.equal((await f.admin.read('website', f.key, 1)).status, 'verified');
  await assert.rejects(f.admin.renew('website', f.key, 3, proof()));
  await assert.rejects(f.admin.supersede('website', f.key, 3, proof()), /Invalid registry transition/);
  const next = await f.admin.supersede('website', f.key, 3, await freshProof(f.pool));
  assert.equal(next.supersedes_version, 3);
  assert.equal(await f.resolve(), null);
});

for (const kind of ['website', 'seller']) test('expired latest ' + kind + ' never falls back', async t => {
  const f = await fixture(t);
  await f.create();
  const key = kind === 'website' ? f.key : f.sellerKey;
  await f.admin.renew(kind, key, 1, { ...proof(30000, 10000), website_version: 1 });
  assert.equal((await f.admin.read(kind, key)).version, 2);
  assert.equal(await f.resolve(), null);
});

test('seller revocation, exact scope, marketplace relationships and supersession', async t => {
  const f = await fixture(t);
  f.site.listing_type = 'marketplace';
  f.site.operator_id = 'market-operator';
  await f.create();
  for (const changed of [{ host: 'sub.' + f.site.host }, { scope: 'demo' }, { provider: 'other' }]) {
    assert.equal(await resolveRegistry(f.database, { ...f.lookup, ...changed }), null);
  }
  await assert.rejects(f.admin.renew('seller', f.sellerKey, 1, { ...f.seller, provider_seller_id: 'changed' }));
  await f.admin.revoke('seller', f.sellerKey, 1, proof());
  assert.equal(await f.resolve(), null);
  await f.admin.supersede('seller', f.sellerKey, 2, { ...await freshProof(f.pool), website_version: 1 });
  assert.equal((await f.resolve()).seller_registry_version, 3);
});

test('transaction failure rolls back registry and audit together', async t => {
  const f = await fixture(t);
  const failing = createRegistryAdmin({ transaction: run => f.database.transaction(async tx => {
    await run(tx);
    throw new Error('rollback probe');
  }) }, () => 'platform-reviewer');
  await assert.rejects(failing.create('website', f.key, f.site), /rollback probe/);
  assert.equal(await f.admin.read('website', f.key), null);
  assert.equal((await f.pool.query("SELECT id FROM audit_events WHERE payload #>> '{record,registry_key}'=$1", [f.key])).rowCount, 0);
});

test('proposal provenance round-trips only for its owner', async t => {
  const a = await preparePostgresTest(t);
  const b = await preparePostgresTest(t);
  const mandate = { mandate_id: randomUUID(), version: 1, status: 'active' };
  const proposal = { proposal_id: randomUUID(), mandate_id: mandate.mandate_id, mandate_version: 1,
    status: 'PENDING', source: 'protected', evidence: { website_registry_version: 2, seller_registry_version: 3,
      fields: { price: { status: 'observed', value: 1200, observed_at: new Date().toISOString(), source: 'fixture' },
        brand: { status: 'conflicting', values: ['first', 'second'] } } } };
  await a.asUser(async () => {
    await saveMandate(mandate, a.database);
    await saveProposal(proposal, a.database);
  });
  await b.asUser(async () => {
    assert.equal(await getProposal(proposal.proposal_id, b.database, a.userId), null);
    await assert.rejects(saveProposal({ ...proposal, owner_id: a.userId }, b.database));
  });
  const stored = await a.asUser(() => getProposal(proposal.proposal_id, a.database));
  assert.deepEqual(stored.evidence, proposal.evidence);
});
