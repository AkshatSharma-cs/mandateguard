import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { migrate } from '../src/migratePostgres.js';
import { assertTestDatabase } from './helpers/postgres.js';

test('PostgreSQL migrations are transactional, repeatable and checksum guarded', async (t) => {
  if (!process.env.TEST_DATABASE_URL || !process.env.DATABASE_URL) throw new Error('Run with npm run test:integration and TEST_DATABASE_URL.');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 5000,
    ssl: process.env.PGSSLMODE === 'disable' ? false : process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : { rejectUnauthorized: true } });
  t.after(() => pool.end());
  await assertTestDatabase(pool);
  const directory = await mkdtemp(path.join(tmpdir(), 'mandateguard-migrations-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const failedMigration = path.join(directory, '0001_failure.sql');
  await writeFile(failedMigration, 'CREATE TABLE migration_rollback_probe(id integer PRIMARY KEY);\nINVALID MIGRATION SQL;\n');
  await assert.rejects(migrate(pool, directory));
  assert.equal((await pool.query("SELECT to_regclass('migration_rollback_probe') AS table_name")).rows[0].table_name, null);
  assert.equal((await pool.query("SELECT count(*)::integer AS count FROM schema_migrations WHERE version='0001_failure.sql'")).rows[0].count, 0);

  await rm(failedMigration);
  const probeMigration = path.join(directory, '0002_probe.sql');
  const sql = 'CREATE TABLE migration_repeat_probe(id integer PRIMARY KEY);';
  await writeFile(probeMigration, sql);
  await migrate(pool, directory);
  await migrate(pool, directory);
  assert.ok((await pool.query("SELECT to_regclass('migration_repeat_probe') AS table_name")).rows[0].table_name);
  await writeFile(probeMigration, `${sql}\n-- checksum mismatch\n`);
  await assert.rejects(migrate(pool, directory), /has changed/);
  const recorded = await pool.query("SELECT checksum FROM schema_migrations WHERE version='0002_probe.sql'");
  assert.equal(recorded.rows[0].checksum.trim().length, 64);
});
