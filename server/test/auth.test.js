import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase, getMandate, saveMandate } from '../src/db.js';
import { runWithUser } from '../src/requestContext.js';
import { createAuthService, verifyPassword } from '../src/auth.js';

test('registration hashes passwords, creates an owner workspace, and supports revocable sessions', async () => {
  const database = createDatabase(':memory:');
  const auth = createAuthService({ database });
  const registered = await auth.register({ email: 'person@example.com', password: 'correct horse battery staple' });
  assert.equal(registered.user.email, 'person@example.com');
  const row = database.prepare('SELECT password_hash FROM users WHERE user_id=?').get(registered.user.user_id);
  assert.notEqual(row.password_hash, 'correct horse battery staple');
  assert.equal(await verifyPassword('correct horse battery staple', row.password_hash), true);
  assert.equal((await auth.login({ email: 'PERSON@example.com', password: 'correct horse battery staple' })).user.user_id, registered.user.user_id);
  await assert.rejects(() => auth.register({ email: 'PERSON@example.com', password: 'correct horse battery staple' }), /already exists/i);
  assert.equal(auth.resolve(registered.rawToken).user_id, registered.user.user_id);
  auth.revoke(registered.rawToken);
  assert.equal(auth.resolve(registered.rawToken), null);
  database.close();
});

test('database mandate reads and writes are scoped to the active request user', () => {
  const database = createDatabase(':memory:');
  const record = (id, owner_id) => ({ mandate_id: id, version: 1, status: 'active', owner_id, updated_at: new Date().toISOString() });
  runWithUser('alice', () => saveMandate(record('alice-task', 'forged-owner'), database));
  runWithUser('bob', () => saveMandate(record('bob-task', 'forged-owner'), database));
  assert.equal(runWithUser('alice', () => getMandate('bob-task', database)), null);
  assert.equal(runWithUser('alice', () => getMandate('alice-task', database)).owner_id, 'alice');
  database.close();
});
