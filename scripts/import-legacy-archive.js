import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';

const inputPath = process.argv[2];
if (!inputPath) throw new Error('Usage: node scripts/import-legacy-archive.js <export.json>');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required. Run `npm run migrate:pg` first.');
const archive = JSON.parse(await readFile(inputPath, 'utf8'));
if (archive.format !== 'mandateguard-legacy-sqlite-v1' || !archive.source_database || !Array.isArray(archive.records)) {
  throw new Error('Unsupported legacy export format.');
}
const expected = Object.values(archive.counts).reduce((sum, count) => sum + count, 0);
if (expected !== archive.records.length) throw new Error(`Export record count mismatch: expected ${expected}, found ${archive.records.length}.`);
for (const item of archive.records) {
  const checksum = createHash('sha256').update(JSON.stringify(item.payload)).digest('hex');
  if (checksum !== item.payload_sha256) throw new Error(`Checksum mismatch in ${item.source_table}/${item.source_key}.`);
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10_000,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: true }, application_name: 'mandateguard-legacy-import' });
const client = await pool.connect();
try {
  await client.query('BEGIN');
  for (const item of archive.records) {
    const inserted = await client.query(`INSERT INTO legacy_archive(source_database,source_table,source_key,owner_status,payload,payload_sha256)
      VALUES($1,$2,$3,'unmapped',$4::jsonb,$5) ON CONFLICT(source_database,source_table,source_key) DO NOTHING RETURNING archive_id`,
    [archive.source_database, item.source_table, item.source_key, JSON.stringify(item.payload), item.payload_sha256]);
    if (!inserted.rowCount) {
      const prior = await client.query('SELECT payload_sha256 FROM legacy_archive WHERE source_database=$1 AND source_table=$2 AND source_key=$3',
        [archive.source_database, item.source_table, item.source_key]);
      if (prior.rows[0]?.payload_sha256.trim() !== item.payload_sha256) throw new Error(`Archive collision for ${item.source_table}/${item.source_key}.`);
    }
  }
  const result = await client.query('SELECT source_table,count(*)::integer AS count FROM legacy_archive WHERE source_database=$1 GROUP BY source_table', [archive.source_database]);
  const actual = Object.fromEntries(result.rows.map((row) => [row.source_table, row.count]));
  for (const [table, count] of Object.entries(archive.counts)) {
    if ((actual[table] ?? 0) !== count) throw new Error(`PostgreSQL archive count mismatch for ${table}: expected ${count}, found ${actual[table] ?? 0}.`);
  }
  await client.query('COMMIT');
  console.log(JSON.stringify({ archived: archive.records.length, source_database: archive.source_database, counts: actual }, null, 2));
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}
