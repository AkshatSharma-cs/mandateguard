import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pool } from '../src/db.js';
import { preparePostgresTest } from './helpers/postgres.js';

const checksum = (payload) => createHash('sha256').update(JSON.stringify(payload)).digest('hex');
const run = (args) => spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8', env: process.env });

test('SQLite export/import preserves archive rows, is retry-safe and rolls back conflicts', async (t) => {
  const { pool: databasePool } = await preparePostgresTest(t);
  const directory = await mkdtemp(path.join(tmpdir(), 'mandateguard-import-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, `legacy-${randomUUID()}.db`);
  const backupPath = path.join(directory, 'backup.db');
  const exportPath = path.join(directory, 'export.json');
  const source = new Database(sourcePath);
  source.exec('CREATE TABLE mandates(mandate_id TEXT PRIMARY KEY, status TEXT); CREATE TABLE proposals(proposal_id TEXT PRIMARY KEY, mandate_id TEXT, status TEXT);');
  source.prepare('INSERT INTO mandates VALUES (?, ?)').run('m-1', 'active');
  source.prepare('INSERT INTO proposals VALUES (?, ?, ?)').run('p-1', 'm-1', 'CAPTURED');
  source.close();
  const originalBytes = await readFile(sourcePath);
  const exported = run(['scripts/export-legacy-sqlite.js', sourcePath, backupPath, exportPath]);
  assert.equal(exported.status, 0, exported.stderr || exported.stdout);
  assert.deepEqual(await readFile(sourcePath), originalBytes);
  const archive = JSON.parse(await readFile(exportPath, 'utf8'));
  const imported = run(['scripts/import-legacy-archive.js', exportPath]);
  assert.equal(imported.status, 0, imported.stderr || imported.stdout);
  assert.match(imported.stdout, /"imported": 2/);
  assert.match(imported.stdout, /"ownership": "unmapped"/);
  const importedRows = await databasePool.query('SELECT source_table,source_key,owner_status,payload FROM legacy_archive WHERE source_database=$1', [archive.source_database]);
  assert.equal(importedRows.rowCount, 2);
  assert.ok(importedRows.rows.every((row) => row.owner_status === 'unmapped'));
  const repeated = run(['scripts/import-legacy-archive.js', exportPath]);
  assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout);
  assert.match(repeated.stdout, /"already_present": 2/);

  const brokenReference = structuredClone(archive);
  brokenReference.records.find((record) => record.source_table === 'proposals').payload.mandate_id = 'missing-mandate';
  const proposalRecord = brokenReference.records.find((record) => record.source_table === 'proposals');
  proposalRecord.payload_sha256 = checksum(proposalRecord.payload);
  const missingPath = path.join(directory, 'missing-reference.json');
  await writeFile(missingPath, JSON.stringify(brokenReference));
  const missing = run(['scripts/import-legacy-archive.js', missingPath]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /missing relationship reference/);

  const conflict = { ...archive, counts: { mandates: 2 }, records: [
    { source_table: 'mandates', source_key: 'm-2', payload: { mandate_id: 'm-2', status: 'active' }, owner_status: 'unmapped' },
    { source_table: 'mandates', source_key: 'm-1', payload: { mandate_id: 'm-1', status: 'tampered' }, owner_status: 'unmapped' },
  ] };
  conflict.records.forEach((record) => { record.payload_sha256 = checksum(record.payload); });
  const conflictPath = path.join(directory, 'conflict.json');
  await writeFile(conflictPath, JSON.stringify(conflict));
  const conflicted = run(['scripts/import-legacy-archive.js', conflictPath]);
  assert.notEqual(conflicted.status, 0);
  assert.match(conflicted.stderr, /Archive collision/);
  assert.equal((await databasePool.query('SELECT 1 FROM legacy_archive WHERE source_database=$1 AND source_key=$2', [archive.source_database, 'm-2'])).rowCount, 0,
    'the earlier insert in the conflicting import must roll back');
});
