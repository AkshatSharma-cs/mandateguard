import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const run = (code, env) => spawnSync(process.execPath, ['--input-type=module', '-e', code], {
  cwd: process.cwd(), env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20_000,
});

test('production refuses SQLite without both explicit demo flags', () => {
  const result = run('await import("./server/src/config.js")', {
    NODE_ENV: 'production', DEMO_MODE: 'false', ALLOW_EPHEMERAL_SQLITE_DEMO: 'false',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing to start with SQLite/);
});

test('production demo requires both flags, a fresh isolated path, and PayPal Sandbox', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'mandateguard-demo-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, 'fresh.sqlite');
  const code = `
    import { app } from './server/src/index.js';
    import { db } from './server/src/db.js';
    const server = app.listen(0, '127.0.0.1', async () => {
      try {
        const origin = 'http://127.0.0.1:' + server.address().port;
        const health = await fetch(origin + '/api/health');
        if (health.status !== 200 || (await health.json()).database !== 'ok') throw new Error('health check failed');
        const status = await (await fetch(origin + '/api/status')).json();
        if (status.demo_mode !== true || status.paypal.env !== 'sandbox') throw new Error('demo disclosure missing');
        const response = await fetch(origin + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'demo-startup@example.test', password: 'demo-password-long-enough-12' }) });
        if (response.status !== 201) throw new Error('registration failed: ' + response.status);
        const cookieHeader = response.headers.get('set-cookie') || '';
        const session = cookieHeader.match(/mg_session=[^;,]+/)?.[0];
        if (!session || !cookieHeader.includes('HttpOnly') || !cookieHeader.includes('Secure')) throw new Error('secure session cookie missing');
        const me = await fetch(origin + '/api/auth/me', { headers: { cookie: session } });
        if (me.status !== 200) throw new Error('session lookup failed');
        const csrfBlocked = await fetch(origin + '/api/v1/profiles', { method: 'POST', headers: { cookie: session, 'content-type': 'application/json' }, body: '{}' });
        if (csrfBlocked.status !== 403) throw new Error('CSRF check did not reject an unprotected mutation');
        const login = await fetch(origin + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'demo-startup@example.test', password: 'demo-password-long-enough-12' }) });
        if (login.status !== 200) throw new Error('login failed');
        console.log('demo-startup-ok');
      } catch (error) { console.error(error); process.exitCode = 1; }
      finally { server.close(() => db.close()); }
    });
  `;
  const result = run(code, {
    NODE_ENV: 'production', DEMO_MODE: 'true', ALLOW_EPHEMERAL_SQLITE_DEMO: 'true',
    DB_PATH: databasePath, HOST: '0.0.0.0', PAYPAL_BASE_URL: 'https://api-m.sandbox.paypal.com',
    APP_BASE_URL: 'https://mandateguard.example.test',
    LLM_MODE: 'replay', INCLUDE_DEMO_LISTINGS: 'true',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /demo-startup-ok/);
});

test('production demo rejects a real-payment PayPal endpoint and a mismatched flag', () => {
  const env = { NODE_ENV: 'production', DB_PATH: path.join(tmpdir(), 'mg-demo-check.sqlite'), DEMO_MODE: 'true',
    ALLOW_EPHEMERAL_SQLITE_DEMO: 'true', PAYPAL_BASE_URL: 'https://api-m.paypal.com', APP_BASE_URL: 'https://mandateguard.example.test' };
  const paypal = run('await import("./server/src/config.js")', env);
  assert.notEqual(paypal.status, 0);
  assert.match(paypal.stderr, /requires PayPal Sandbox/);
  const mismatch = run('await import("./server/src/config.js")', { ...env, DEMO_MODE: 'false' });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /must both be true or both be false/);
});
