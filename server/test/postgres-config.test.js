import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const config = (env) => spawnSync(process.execPath, ['--input-type=module', '-e', 'await import("./server/src/config.js")'], {
  cwd: process.cwd(), env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20_000,
});

test('production requires PostgreSQL and never falls back to SQLite', () => {
  const result = config({ NODE_ENV: 'production', DATABASE_URL: undefined, DEMO_MODE: 'true' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires DATABASE_URL for PostgreSQL/);
});

test('production requires verified PostgreSQL TLS', () => {
  const result = config({ NODE_ENV: 'production', DATABASE_URL: 'postgresql://user:secret@example.test/db', PGSSLMODE: 'disable' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires verified PostgreSQL TLS/);
  assert.doesNotMatch(result.stderr, /secret/);
});

test('production requires APPROVAL_HMAC_SECRET for purchase approval integrity', () => {
  const result = config({ NODE_ENV: 'production', DATABASE_URL: 'postgresql://user:secret@example.test/db', PGSSLMODE: 'verify-full', APPROVAL_HMAC_SECRET: '' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /APPROVAL_HMAC_SECRET/);
  assert.doesNotMatch(result.stderr, /secret/);
});

test('demo mode remains PayPal Sandbox-only', () => {
  const result = config({ NODE_ENV: 'test', DEMO_MODE: 'true', PAYPAL_BASE_URL: 'https://api-m.paypal.com' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires PayPal Sandbox/);
});
