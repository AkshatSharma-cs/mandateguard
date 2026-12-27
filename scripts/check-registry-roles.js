import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createDatabase, createPool } from '../server/src/db.js';
import { preparePostgresTest } from '../server/test/helpers/postgres.js';
import { platformRegistry } from './registry-admin.js';
import { resolveOffer } from '../server/src/policy/registry.js';
import { canonicalizeAudit, createAudit } from '../server/src/audit.js';
import { inventory } from '../server/src/catalogue/demo.js';

test('separate logins enforce registry and application privileges', async t => {
  const target = new URL(process.env.DATABASE_URL);
  assert.equal(target.host, '127.0.0.1:55439');
  assert.equal(target.pathname, '/mandateguard_test_005b');
  const schema = target.searchParams.get('options').split('=')[1];
  assert.match(schema, /^mg_test_[a-f0-9]{32}$/);
  const { database, userId, asUser } = await preparePostgresTest(t);
  let grants = (await readFile(new URL('./registry-grants.sql', import.meta.url), 'utf8')).replaceAll(':"schema"', schema);
  const connections = {};
  for (const role of ['runtime', 'writer']) {
    const username = process.env['TEST_' + role + '_USER'];
    assert.match(username, new RegExp('^mg_' + role + '_[a-f0-9]{32}$'));
    grants = grants.replaceAll(':"' + role + '"', username);
    target.username = username;
    target.password = process.env['TEST_' + role + '_PASSWORD'];
    const connection = createDatabase(createPool({ connectionString: target.href }));
    t.after(() => connection.close());
    connections[role] = connection;
  }
  // Seed a valid pre-R1 ownerless application event in the historical system chain.
  const id = Number((await database.query("SELECT nextval('audit_events_id_seq') AS id")).rows[0].id);
  const historical = { id, ts: new Date().toISOString(), actor: 'system', event_type: 'HISTORICAL_APP_EVENT',
    chain_id: 'system', chain_version: 2, chain_seq: 1, owner_id: null, mandate_id: null, proposal_id: null,
    payload: 'null', prev_hash: '' };
  const hash = createHash('sha256').update(canonicalizeAudit(historical)).digest('hex');
  await database.query(`INSERT INTO audit_events
    (id,ts,actor,event_type,payload,prev_hash,hash,chain_version,chain_id,chain_seq)
    VALUES($1,$2,'system','HISTORICAL_APP_EVENT','null','',$3,2,'system',1)`, [id, historical.ts, hash]);

  await database.query(grants);
  const { runtime, writer } = connections;
  for (const role of ['runtime', 'writer']) {
    const row = (await connections[role].query("SELECT current_user, has_schema_privilege(current_schema(),'CREATE') AS ddl")).rows[0];
    assert.equal(row.current_user, process.env['TEST_' + role + '_USER']);
    assert.equal(row.ddl, false);
  }
  await assert.rejects(platformRegistry(runtime).history('website', 'demo'), /authority/);
  await assert.rejects(platformRegistry(database).history('website', 'demo'), /authority/);
  for (const table of ['website_registry', 'seller_registry']) {
    await assert.rejects(runtime.query('SELECT * FROM ' + table), { code: '42501' });
    await assert.rejects(runtime.query('INSERT INTO ' + table + ' DEFAULT VALUES'), { code: '42501' });
    await assert.rejects(writer.query('DELETE FROM ' + table), { code: '42501' });
  }
  await assert.rejects(writer.query('SELECT * FROM proposals'), { code: '42501' });
  await assert.rejects(runtime.query('SELECT * FROM schema_migrations'), { code: '42501' });
  await runtime.query('SELECT * FROM proposals LIMIT 0');
  const applicationAudit = createAudit(runtime);
  const started = await applicationAudit.append({ actor: 'system', event_type: 'APP_STARTED' });
  assert.equal(started.chain_id, 'application');
  const logged = await asUser(() => applicationAudit.append({ actor: 'user', event_type: 'USER_ACTION' }));
  assert.equal(logged.chain_id, 'user:' + userId);
  assert.equal(logged.owner_id, userId);
  await assert.rejects(asUser(() => applicationAudit.append({
    actor: 'user', owner_id: '00000000-0000-0000-0000-000000000001', event_type: 'USER_ACTION',
  })), /Audit owner/);
  const insertAudit = (connection, owner, chain, eventType) => connection.query(`
    INSERT INTO audit_events (ts, actor, event_type, owner_id, payload, prev_hash, hash, chain_version, chain_id, chain_seq)
    VALUES(now(), current_user, $3, $1, 'null', '', 'fixture', 2, $2, 100)`, [owner, chain, eventType]);
  await assert.rejects(insertAudit(runtime, null, 'system', 'APP_STARTED'), { code: '42501' });
  await assert.rejects(insertAudit(runtime, userId, 'application', 'USER_ACTION'), { code: '42501' });
  await assert.rejects(insertAudit(runtime, null, 'application', 'REGISTRY_CHANGE'), { code: '42501' });
  await assert.rejects(insertAudit(writer, null, 'application', 'APP_STARTED'), { code: '42501' });
  const admin = platformRegistry(writer);
  const now = Date.now() - 1000;
  const proof = { verification_source: 'controlled inventory', evidence_ref: 'demo', evidence_hash: 'a'.repeat(64),
    source_class: 'owner_registry', observed_at: new Date(now).toISOString(), verified_at: new Date(now).toISOString(),
    review_at: new Date(now + 3600000).toISOString(), expires_at: new Date(now + 3600000).toISOString() };
  await admin.create('website', 'role-site', { ...proof, scope: 'demo', host: 'demo.localhost',
    operator_id: 'demo:store', listing_type: 'direct_retailer' });
  const ready = await applicationAudit.append({ actor: 'system', event_type: 'APP_READY' });
  assert.equal(ready.prev_hash, started.hash);
  assert.equal(ready.chain_seq, 2);
  await assert.rejects(admin.create('website', 'invalid-scope', { ...proof, scope: 'invalid', host: 'test.localhost',
    operator_id: 'demo:store', listing_type: 'direct_retailer' }), { code: '23514' });
  assert.equal((await admin.history('website', 'invalid-scope')).length, 0);
  assert.equal((await writer.query('SELECT count(*)::int n FROM audit_events')).rows[0].n, 2);
  await admin.create('seller', 'role-store', { ...proof, scope: 'demo', provider: 'mg_demo',
    provider_seller_id: 'controlled-store', seller_id: 'demo:store', website_key: 'role-site', website_version: 1 });
  assert.equal((await resolveOffer(inventory()[0], runtime)).seller_registry_version, 1);
  await admin.revoke('seller', 'role-store', 1, proof);
  assert.equal(await resolveOffer(inventory()[0], runtime), null);
  assert.equal((await admin.history('seller', 'role-store')).length, 2);
  assert.equal((await writer.query('SELECT count(*)::int n FROM registry_runtime')).rows[0].n, 0);
  assert.equal((await runtime.query("SELECT count(*)::int n FROM audit_events WHERE event_type='REGISTRY_CHANGE'")).rows[0].n, 0);
  assert.equal((await writer.query("SELECT count(*)::int n FROM audit_events WHERE event_type='REGISTRY_CHANGE'")).rows[0].n, 3);
  assert.equal((await writer.query('SELECT count(*)::int n FROM audit_events')).rows[0].n, 4);
  const appChain = await applicationAudit.verifyChain();
  assert.equal(appChain.ok, true);
  assert.equal(appChain.chains.application.length, 2);
  assert.equal(appChain.chains['user:' + userId].length, 1);
  assert.equal(appChain.chains.system, undefined);
  const platformChain = await createAudit(writer).verifyChain({ chain_id: 'system' });
  assert.equal(platformChain.ok, true);
  assert.equal(platformChain.chains.system.length, 4);
});
