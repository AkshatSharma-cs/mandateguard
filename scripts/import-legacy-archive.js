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
const seen = new Set();
const exportedCounts = {};
for (const item of archive.records) {
  if (!item.source_table || typeof item.source_key !== 'string' || !item.source_key) throw new Error('Every record must have a source table and key.');
  const recordId = `${item.source_table}\0${item.source_key}`;
  if (seen.has(recordId)) throw new Error(`Duplicate export record ${item.source_table}/${item.source_key}.`);
  seen.add(recordId);
  exportedCounts[item.source_table] = (exportedCounts[item.source_table] ?? 0) + 1;
  const checksum = createHash('sha256').update(JSON.stringify(item.payload)).digest('hex');
  if (checksum !== item.payload_sha256) throw new Error(`Checksum mismatch in ${item.source_table}/${item.source_key}.`);
}
for (const [table, count] of Object.entries(archive.counts)) {
  if (exportedCounts[table] !== count) throw new Error(`Export count mismatch for ${table}: expected ${count}, found ${exportedCounts[table] ?? 0}.`);
}
const keysByTable = new Map();
for (const item of archive.records) {
  if (!keysByTable.has(item.source_table)) keysByTable.set(item.source_table, new Set());
  keysByTable.get(item.source_table).add(item.source_key);
}
const references = {
  workspaces: [['owner_user_id', 'users']],
  workspace_members: [['workspace_id', 'workspaces'], ['user_id', 'users']],
  auth_sessions: [['user_id', 'users']],
  proposals: [['mandate_id', 'mandates']],
  evaluations: [['mandate_id', 'mandates']],
  purchase_approvals: [['proposal_id', 'proposals'], ['owner_id', 'users']],
};
const missingReferences = [];
for (const item of archive.records) {
  for (const [field, targetTable] of references[item.source_table] ?? []) {
    const target = item.payload?.[field];
    if (target != null && !keysByTable.get(targetTable)?.has(String(target))) {
      missingReferences.push(`${item.source_table}/${item.source_key}.${field} -> ${targetTable}/${target}`);
    }
  }
}
if (missingReferences.length) throw new Error(`Legacy export has ${missingReferences.length} missing relationship reference(s): ${missingReferences.slice(0, 5).join('; ')}`);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10_000,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: process.env.PGSSLMODE !== 'require' }, application_name: 'mandateguard-legacy-import' });
let client;
let insertedCount = 0;
let existingCount = 0;
try {
  client = await pool.connect();
  await client.query('BEGIN');
  for (const item of archive.records) {
    const inserted = await client.query(`INSERT INTO legacy_archive(source_database,source_table,source_key,owner_status,payload,payload_sha256)
      VALUES($1,$2,$3,'unmapped',$4::jsonb,$5) ON CONFLICT(source_database,source_table,source_key) DO NOTHING RETURNING archive_id`,
    [archive.source_database, item.source_table, item.source_key, JSON.stringify(item.payload), item.payload_sha256]);
    if (inserted.rowCount) insertedCount += 1;
    else {
      existingCount += 1;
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
  if (Object.keys(actual).some((table) => !Object.hasOwn(archive.counts, table))) throw new Error('PostgreSQL archive contains records not present in this export.');
  await client.query('COMMIT');
  console.log(JSON.stringify({ imported: insertedCount, already_present: existingCount, source_database: archive.source_database,
    counts: actual, validation: { record_checksums: 'passed', table_counts: 'passed', duplicate_keys: 'none', missing_references: 'none', ownership: 'unmapped' } }, null, 2));
} catch (error) {
  if (client) try { await client.query('ROLLBACK'); } catch { /* preserve the import failure */ }
  console.error(JSON.stringify({ imported: 0, already_present: existingCount, source_database: archive.source_database,
    failures: [error?.message ?? 'Import failed'], validation: { rolled_back: true } }));
  throw error;
} finally {
  client?.release();
  await pool.end();
}
