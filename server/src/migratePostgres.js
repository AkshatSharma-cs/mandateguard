import { Pool } from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from './config.js';

export function createMigrationPool(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('DATABASE_URL is required for PostgreSQL migrations.');
  const ssl = config.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: config.PGSSLMODE === 'verify-full' };
  return new Pool({ connectionString, max: 1, connectionTimeoutMillis: config.PG_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: config.PG_IDLE_TIMEOUT_MS, ssl, application_name: 'mandateguard-migrations' });
}

export async function migrate(pool, directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations')) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [714209812]);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, checksum char(64) NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    const names = (await readdir(directory)).filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name)).sort();
    for (const name of names) {
      const sql = await readFile(path.join(directory, name), 'utf8');
      const { createHash } = await import('node:crypto');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const prior = await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [name]);
      if (prior.rowCount) {
        if (prior.rows[0].checksum.trim() !== checksum) throw new Error(`Applied migration ${name} has changed.`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(version,checksum) VALUES($1,$2)', [name, checksum]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    try { await client.query('SELECT pg_advisory_unlock($1)', [714209812]); } finally { client.release(); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pool = createMigrationPool();
  try { await migrate(pool); console.log('PostgreSQL migrations are current.'); }
  finally { await pool.end(); }
}
