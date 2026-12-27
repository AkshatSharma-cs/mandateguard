import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { app } from '../src/index.js';
import { createAuthService, sessionCookies, verifyPassword } from '../src/auth.js';
import { createAudit } from '../src/audit.js';
import { getEvaluation, getMandate, getProposal, saveEvaluation, saveMandate, saveProposal } from '../src/db.js';
import { preparePostgresTest } from './helpers/postgres.js';

function cookieMap(setCookieHeaders) {
  const out = {};
  for (const header of setCookieHeaders) {
    const [pair] = header.split(';');
    const eq = pair.indexOf('=');
    out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

async function startApp(t) {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('PostgreSQL registration, password hashing, session lifecycle and duplicate email protection', async (t) => {
  const { database, pool } = await preparePostgresTest(t);
  let instant = new Date('2026-12-17T00:00:00.000Z');
  const auth = createAuthService({ database, clock: () => new Date(instant) });
  const registered = await auth.register({ email: `person-${randomUUID()}@example.invalid`, password: 'correct horse battery staple' });
  t.after(() => pool.query('DELETE FROM users WHERE user_id=$1', [registered.user.user_id]));
  assert.equal(registered.user.email.startsWith('person-'), true);
  const row = await database.query('SELECT password_hash FROM users WHERE user_id=$1', [registered.user.user_id]);
  assert.notEqual(row.rows[0].password_hash, 'correct horse battery staple');
  assert.equal(await verifyPassword('correct horse battery staple', row.rows[0].password_hash), true);
  assert.equal(await verifyPassword('wrong password value', row.rows[0].password_hash), false);
  assert.equal(await auth.login({ email: registered.user.email.toUpperCase(), password: 'correct horse battery staple' }).then((v) => v.user.user_id), registered.user.user_id);
  await assert.rejects(auth.login({ email: registered.user.email, password: 'wrong password value' }), (error) => error.code === 'INVALID_CREDENTIALS' && error.status === 401);
  await assert.rejects(auth.login({ email: `missing-${randomUUID()}@example.invalid`, password: 'correct horse battery staple' }), (error) => error.code === 'INVALID_CREDENTIALS' && error.status === 401);
  await assert.rejects(auth.register({ email: registered.user.email.toUpperCase(), password: 'correct horse battery staple' }), (error) => error.code === 'EMAIL_UNAVAILABLE');
  assert.equal((await auth.resolve(registered.rawToken)).user_id, registered.user.user_id);
  await auth.revoke(registered.rawToken);
  assert.equal(await auth.resolve(registered.rawToken), null);

  const expiring = await auth.login({ email: registered.user.email, password: 'correct horse battery staple' });
  instant = new Date(Date.parse(expiring.expiresAt) + 1);
  assert.equal(await auth.resolve(expiring.rawToken), null);
  assert.equal((await pool.query('SELECT count(*)::integer AS count FROM auth_sessions WHERE user_id=$1', [registered.user.user_id])).rows[0].count, 3);
});

test('PostgreSQL repository scopes reads and writes to the authenticated user', async (t) => {
  const first = await preparePostgresTest(t);
  const second = await preparePostgresTest(t);
  const now = new Date().toISOString();
  const audit = createAudit(first.database);
  const record = (id, owner_id) => ({ mandate_id: id, version: 1, status: 'active', owner_id, updated_at: now });
  const m1 = `task-${first.userId}`;
  const m2 = `task-${second.userId}`;
  await first.asUser(() => saveMandate(record(m1, 'forged-owner'), first.database));
  await second.asUser(() => saveMandate(record(m2, 'forged-owner'), second.database));
  assert.equal(await first.asUser(() => getMandate(m2, first.database)), null);
  assert.equal((await first.asUser(() => getMandate(m1, first.database))).owner_id, first.userId);

  const p1 = { proposal_id: `prop-${first.userId}`, mandate_id: m1, mandate_version: 1, status: 'ALLOWED', source: 'protected', currency: 'USD', total_cents: 1000, items: [], created_at: now };
  const p2 = { proposal_id: `prop-${second.userId}`, mandate_id: m2, mandate_version: 1, status: 'ALLOWED', source: 'protected', currency: 'USD', total_cents: 1200, items: [], created_at: now };
  await first.asUser(() => saveProposal(p1, first.database));
  await second.asUser(() => saveProposal(p2, second.database));
  assert.equal(await first.asUser(() => getProposal(p2.proposal_id, first.database)), null);
  assert.equal((await first.asUser(() => getProposal(p1.proposal_id, first.database))).owner_id, first.userId);
  await assert.rejects(second.asUser(() => saveProposal({ ...p1, status: 'CAPTURED' }, second.database)), (error) => error.code === 'OWNER_CONFLICT');

  const e1 = { evaluation_id: `eval-${first.userId}`, mandate_id: m1, decision: 'ALLOW', created_at: now };
  const e2 = { evaluation_id: `eval-${second.userId}`, mandate_id: m2, decision: 'BLOCK', created_at: now };
  await first.asUser(() => saveEvaluation(e1, first.database));
  await second.asUser(() => saveEvaluation(e2, second.database));
  assert.equal(await first.asUser(() => getEvaluation(e2.evaluation_id, first.database)), null);
  assert.equal((await first.asUser(() => getEvaluation(e1.evaluation_id, first.database))).owner_id, first.userId);
  await assert.rejects(second.asUser(() => saveEvaluation({ ...e1, decision: 'BLOCK' }, second.database)), (error) => error.code === 'OWNER_CONFLICT');

  await first.asUser(() => audit.append({ actor: 'user', event_type: 'MANDATE_CONFIRMED', mandate_id: m1, proposal_id: p1.proposal_id, payload: { v: 1 } }));
  await second.asUser(() => audit.append({ actor: 'user', event_type: 'MANDATE_CONFIRMED', mandate_id: m2, proposal_id: p2.proposal_id, payload: { v: 1 } }));
  const firstEvents = await first.asUser(() => audit.list({ mandate_id: m1 }));
  assert.equal(firstEvents.length, 1);
  assert.equal(await first.asUser(() => audit.list({ mandate_id: m2 })).then((rows) => rows.length), 0);
  assert.equal(await first.asUser(() => audit.list({ proposal_id: p2.proposal_id })).then((rows) => rows.length), 0);
});

test('HTTP auth and tenant-isolation regression across protected Express routes', async (t) => {
  const { pool } = await preparePostgresTest(t);
  const base = await startApp(t);
  const suffix = randomUUID();
  const userAEmail = `alice-${suffix}@example.invalid`;
  const userBEmail = `bob-${suffix}@example.invalid`;
  const password = 'correct horse battery staple';

  // Unauthenticated access to protected routes must fail with 401.
  for (const route of ['/api/auth/me', '/api/mandates/active', '/api/v1/profiles', '/api/audit']) {
    const res = await fetch(`${base}${route}`);
    assert.equal(res.status, 401, `expected 401 for unauthenticated ${route}`);
  }
  const unauthPost = await fetch(`${base}/api/v1/profiles`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unauthPost.status, 401);

  const regA = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: userAEmail, password }) });
  assert.equal(regA.status, 201);
  const bodyA = await regA.json();
  t.after(() => pool.query('DELETE FROM users WHERE user_id=$1', [bodyA.user.user_id]));
  const cookiesA = cookieMap(regA.headers.getSetCookie());
  assert.ok(cookiesA.mg_session && cookiesA.mg_csrf);
  const headerA = { cookie: `mg_session=${cookiesA.mg_session}; mg_csrf=${cookiesA.mg_csrf}`, 'x-csrf-token': cookiesA.mg_csrf, 'content-type': 'application/json' };

  const regB = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: userBEmail, password }) });
  assert.equal(regB.status, 201);
  const bodyB = await regB.json();
  t.after(() => pool.query('DELETE FROM users WHERE user_id=$1', [bodyB.user.user_id]));
  const cookiesB = cookieMap(regB.headers.getSetCookie());
  const headerB = { cookie: `mg_session=${cookiesB.mg_session}; mg_csrf=${cookiesB.mg_csrf}`, 'x-csrf-token': cookiesB.mg_csrf, 'content-type': 'application/json' };

  // Invalid credentials rejected on login route.
  const badLogin = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: userAEmail, password: 'incorrect password here' }) });
  assert.equal(badLogin.status, 401);

  // /api/auth/me returns authenticated user.
  const meA = await fetch(`${base}/api/auth/me`, { headers: { cookie: headerA.cookie } });
  assert.equal(meA.status, 200);
  assert.equal((await meA.json()).user.user_id, bodyA.user.user_id);

  // User A creates and confirms a profile via HTTP (with CSRF required).
  const noCsrf = await fetch(`${base}/api/v1/profiles`, { method: 'POST', headers: { cookie: headerA.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ limits: { max_total: '50.00', allow_bundles: false, allow_addons: false, require_first_party: false, allowed_domains: ['amazon.com'] } }) });
  assert.equal(noCsrf.status, 403);

  const createdProfile = await fetch(`${base}/api/v1/profiles`, { method: 'POST', headers: headerA,
    body: JSON.stringify({ limits: { max_total: '50.00', allow_bundles: false, allow_addons: false, require_first_party: false, allowed_domains: ['amazon.com'] } }) });
  assert.equal(createdProfile.status, 201);
  const { profile } = await createdProfile.json();

  // User B cannot view, confirm, or revoke User A's profile/mandate.
  const bGetMandate = await fetch(`${base}/api/mandates/${encodeURIComponent(profile.mandate_id)}`, { headers: { cookie: headerB.cookie } });
  assert.equal(bGetMandate.status, 404);
  const bConfirm = await fetch(`${base}/api/v1/profiles/${encodeURIComponent(profile.mandate_id)}/confirm`, { method: 'POST', headers: headerB, body: '{}' });
  assert.equal(bConfirm.status, 404);
  const bRevoke = await fetch(`${base}/api/mandates/${encodeURIComponent(profile.mandate_id)}/revoke`, { method: 'POST', headers: headerB, body: '{}' });
  assert.equal(bRevoke.status, 404);
  const bListProfiles = await fetch(`${base}/api/v1/profiles`, { headers: { cookie: headerB.cookie } });
  assert.equal((await bListProfiles.json()).profiles.length, 0);
  const bAudit = await fetch(`${base}/api/audit?mandate_id=${encodeURIComponent(profile.mandate_id)}`, { headers: { cookie: headerB.cookie } });
  assert.equal(bAudit.status, 200);
  const bAuditBody = await bAudit.json();
  assert.equal(bAuditBody.chain_ok, true);
  assert.equal(bAuditBody.events.length, 0);

  // User A sees own profile and audit record.
  const aAudit = await fetch(`${base}/api/audit?mandate_id=${encodeURIComponent(profile.mandate_id)}`, { headers: { cookie: headerA.cookie } });
  assert.equal(aAudit.status, 200);
  const aAuditBody = await aAudit.json();
  assert.equal(aAuditBody.chain_ok, true);
  assert.ok(aAuditBody.events.length >= 1);

  // Logout invalidates User A's session.
  const logout = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: headerA, body: '{}' });
  assert.equal(logout.status, 204);
  const meAfterLogout = await fetch(`${base}/api/auth/me`, { headers: { cookie: headerA.cookie } });
  assert.equal(meAfterLogout.status, 401);
});

test('guest sessions isolate workspaces, expire, retire authentication and convert atomically', async t => {
  const { database, pool } = await preparePostgresTest(t);
  let now = Date.now();
  const auth = createAuthService({ database, clock: () => new Date(now) });
  const a = await auth.startGuest(), b = await auth.startGuest();
  assert.notEqual(a.user.user_id, b.user.user_id);
  assert.notEqual(a.rawToken, b.rawToken);
  assert.equal(Date.parse(a.expiresAt)-now,43200000);
  const stored = (await pool.query('SELECT token_hash,csrf_hash,expires_at FROM auth_sessions WHERE user_id=$1',[a.user.user_id])).rows[0];
  assert.match(stored.token_hash.trim(),/^[a-f0-9]{64}$/);
  assert.notEqual(stored.token_hash.trim(),a.rawToken);
  assert.notEqual(stored.csrf_hash.trim(),a.csrfToken);
  assert.equal(+stored.expires_at,Date.parse(a.expiresAt));
  assert.equal((await auth.resolve(a.rawToken)).guest, true);
  const { runWithUser } = await import('../src/requestContext.js');
  const mandateId = randomUUID();
  await runWithUser(a.user.user_id, () => saveMandate({ mandate_id: mandateId, kind:'task', version:1,
    status:'active', owner_id:a.user.user_id, created_at:new Date(now).toISOString() }, database));
  assert.equal(await runWithUser(b.user.user_id, () => getMandate(mandateId, database)), null);
  const email = randomUUID()+'@example.invalid', password='local fixture password';
  const converted = await auth.register({ email, password, guestSession:await auth.resolve(a.rawToken) });
  assert.equal(converted.user.user_id, a.user.user_id);
  assert.equal(converted.user.workspace_id, a.user.workspace_id);
  assert.notEqual(converted.csrfToken, a.csrfToken);
  assert.equal(await auth.resolve(a.rawToken), null);
  assert.equal((await auth.resolve(converted.rawToken)).guest, false);
  assert.ok(await runWithUser(converted.user.user_id, () => getMandate(mandateId, database)));
  const separate = await auth.startGuest();
  const signedIn = await auth.login({ email, password, oldSession: separate.rawToken });
  assert.equal(signedIn.user.user_id, a.user.user_id);
  assert.equal(await auth.resolve(separate.rawToken), null);
  assert.equal((await pool.query('SELECT count(*)::int n FROM workspaces WHERE owner_user_id=$1',[separate.user.user_id])).rows[0].n,1);
  now = Date.parse(b.expiresAt);
  assert.equal(await auth.resolve(b.rawToken), null);
  await assert.rejects(auth.startGuest(b.rawToken), {code:'SESSION_EXPIRED'});
  await auth.startGuest(b.rawToken,true);
  assert.equal((await pool.query('SELECT revoked_at IS NOT NULL AS expired FROM auth_sessions WHERE user_id=$1',[b.user.user_id])).rows[0].expired,true);
});

test('guest HTTP creation is origin bound, rate limited and tenant writes require CSRF', async t => {
  await preparePostgresTest(t);
  const { default: config } = await import('../src/config.js');
  const base = await startApp(t);
  const endpoint = base+'/api/auth/guest';
  const post = (origin, body = {}) => fetch(endpoint,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await post('https://unrelated.invalid')).status,403);
  const origin = new URL(config.APP_BASE_URL).origin;
  const guest = await post(origin);
  assert.equal(guest.status,201);
  const cookies=guest.headers.getSetCookie();
  function attributes(lines) {
    return lines.map(line => line.split('; ').slice(1).sort());
  }
  assert.deepEqual(attributes(cookies), [['HttpOnly','Path=/','SameSite=Lax'],['Path=/','SameSite=Lax']]);
  const production = sessionCookies({ rawToken: 'fixture', csrfToken: 'fixture', guest: true,
    expiresAt: new Date(Date.now()+43200000).toISOString() }, true);
  assert.deepEqual(attributes(production), [['HttpOnly','Path=/','SameSite=Lax','Secure'],['Path=/','SameSite=Lax','Secure']]);
  const values=cookieMap(cookies);
  const cookie=Object.entries(values).map(x=>x.join('=')).join('; ');
  const profile=await fetch(base+'/api/v1/profiles',{method:'POST',headers:{cookie,'content-type':'application/json'},body:'{}'});
  assert.equal(profile.status,403);
  const me=await fetch(base+'/api/auth/me',{headers:{cookie}});
  const data=await me.json();
  assert.equal(data.user.guest,true);
  assert.equal(data.user.email,undefined);
  for(let i=0;i<8;i++) assert.equal((await post(origin)).status,201);
  assert.equal((await post(origin)).status,429);
  const logout=await fetch(base+'/api/auth/logout',{method:'POST',headers:{cookie,'x-csrf-token':values.mg_csrf}});
  assert.equal(logout.status,204);
  assert.equal((await fetch(base+'/api/auth/me',{headers:{cookie}})).status,401);
});

test('guest conversion rejects exact expiry reached while awaiting the identity lock', async t => {
  const { database, pool } = await preparePostgresTest(t);
  let now = Date.now();
  const guest = await createAuthService({ database, clock: () => new Date(now) }).startGuest();
  const snapshot = await createAuthService({ database, clock: () => new Date(now) }).resolve(guest.rawToken);
  const blocker = await pool.connect();
  const waiting = Promise.withResolvers();
  let converting;
  const observed = { ...database, transaction: callback => database.transaction(async tx => {
    const { rows: [pid] } = await tx.query('SELECT pg_backend_pid() AS pid');
    waiting.resolve(pid.pid);
    return callback(tx);
  }) };
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM users WHERE user_id=$1 FOR UPDATE', [guest.user.user_id]);
    converting = createAuthService({ database: observed, clock: () => new Date(now) })
      .register({ email: randomUUID()+'@example.invalid', password: 'local fixture password', guestSession: snapshot })
      .then(() => null, error => error.code);
    const pid = await waiting.promise;
    await t.waitFor(async () => {
      const { rows: [state] } = await blocker.query('SELECT cardinality(pg_blocking_pids($1)) AS blockers', [pid]);
      assert.ok(state.blockers > 0);
    });
    now = Date.parse(guest.expiresAt);
    await blocker.query('COMMIT');
    assert.equal(await converting, 'SESSION_EXPIRED');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await converting;
  }
  assert.equal((await pool.query('SELECT guest_expires_at IS NOT NULL AS guest FROM users WHERE user_id=$1',
    [guest.user.user_id])).rows[0].guest, true);
});

test('guest conversion allows one concurrent winner and preserves an eligible guest after duplicate email', async t => {
  const { database } = await preparePostgresTest(t);
  const auth = createAuthService({ database });
  const password = 'local fixture password';
  const taken = randomUUID() + '@example.invalid';
  await auth.register({ email: taken, password });
  const guest = await auth.startGuest();
  const snapshot = await auth.resolve(guest.rawToken);
  await assert.rejects(auth.register({ email: taken, password, guestSession: snapshot }), { code: 'EMAIL_UNAVAILABLE' });
  assert.equal((await auth.resolve(guest.rawToken)).user_id, guest.user.user_id);
  const pair = await Promise.allSettled(Array.from({length: 2}, () =>
    auth.register({ email: randomUUID() + '@example.invalid', password, guestSession: snapshot })));
  const success = pair.filter(result => result.status === 'fulfilled');
  assert.equal(success.length, 1);
  assert.equal(success[0].value.user.workspace_id, guest.user.workspace_id);
  assert.equal(pair.find(result => result.status === 'rejected').reason.code, 'SESSION_EXPIRED');
  assert.equal(await auth.resolve(guest.rawToken), null);
});

test('guest conversion denies a revoked session even with a current identity', async t => {
  const { database } = await preparePostgresTest(t);
  const auth = createAuthService({ database });
  const guest = await auth.startGuest();
  const snapshot = await auth.resolve(guest.rawToken);
  await auth.revoke(guest.rawToken);
  await assert.rejects(auth.register({ email: randomUUID() + '@example.invalid',
    password: 'local fixture password', guestSession: snapshot }), { code:'SESSION_EXPIRED' });
  const { rows: [row] } = await database.query('SELECT guest_expires_at > now() AS current FROM users WHERE user_id=$1', [guest.user.user_id]);
  assert.equal(row.current, true);
});
