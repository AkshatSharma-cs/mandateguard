import { after } from 'node:test';
import { randomUUID } from 'node:crypto';
import { migrate } from '../../src/migratePostgres.js';
import { db, pool } from '../../src/db.js';
import { runWithUser } from '../../src/requestContext.js';

let migrations;
let closed = false;
after(async () => { if (!closed) { closed = true; await db.close(); } });

export async function assertTestDatabase(databasePool, connectionString = process.env.TEST_DATABASE_URL) {
  if (!connectionString) throw new Error('PostgreSQL integration tests require TEST_DATABASE_URL; DATABASE_URL fallback is disabled.');
  if (process.env.NODE_ENV === 'production') throw new Error('Integration tests cannot run with NODE_ENV=production.');
  const url = new URL(connectionString);
  const expected = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/(^|[_-])test([_-]|$)|testing/i.test(expected)) throw new Error('Test database name must contain a standalone test marker.');
  const identity = await databasePool.query('SELECT current_database() AS database');
  if (identity.rows[0].database !== expected) throw new Error('Connected database does not match TEST_DATABASE_URL identity.');
}

export async function preparePostgresTest(t) {
  if (!process.env.TEST_DATABASE_URL) throw new Error('PostgreSQL integration tests require TEST_DATABASE_URL; DATABASE_URL fallback is disabled.');
  if (!process.env.DATABASE_URL) throw new Error('Integration runner must explicitly set DATABASE_URL from TEST_DATABASE_URL after identity checks.');
  const expectedUrl = new URL(process.env.TEST_DATABASE_URL);
  const runtimeUrl = new URL(process.env.DATABASE_URL);
  if (expectedUrl.hostname !== runtimeUrl.hostname || expectedUrl.port !== runtimeUrl.port || expectedUrl.username !== runtimeUrl.username
    || decodeURIComponent(expectedUrl.pathname) !== decodeURIComponent(runtimeUrl.pathname))
    throw new Error('Runtime database target does not match TEST_DATABASE_URL.');
  if (process.env.NODE_ENV === 'production') throw new Error('Integration tests cannot run with NODE_ENV=production.');
  migrations ??= migrate(pool);
  await migrations;
  await assertTestDatabase(pool);
  const userId = randomUUID();
  const email = `test-${userId}@example.invalid`;
  await pool.query('INSERT INTO users(user_id,email,password_hash) VALUES($1,$2,$3)', [userId, email, 'integration-fixture']);
  const workspaceId = randomUUID();
  await pool.query("INSERT INTO workspaces(workspace_id,owner_user_id,name,kind) VALUES($1,$2,'Test workspace','personal')", [workspaceId, userId]);
  await pool.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'OWNER')", [workspaceId, userId]);
  t.after(async () => { await pool.query('DELETE FROM users WHERE user_id=$1', [userId]); });
  return { database: db, pool, userId, email, workspaceId,
    asUser: (callback) => runWithUser(userId, callback),
    middleware: (_req, _res, next) => runWithUser(userId, next) };
}

export const jsonRequest = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
