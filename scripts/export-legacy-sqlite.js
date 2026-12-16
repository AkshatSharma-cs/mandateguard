import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [sourcePath, backupPath, exportPath] = process.argv.slice(2);
if (!sourcePath || !backupPath || !exportPath) {
  throw new Error('Usage: node scripts/export-legacy-sqlite.js <source.db> <backup.db> <export.json>');
}
if (path.resolve(sourcePath) === path.resolve(backupPath) || path.resolve(sourcePath) === path.resolve(exportPath)) {
  throw new Error('Backup and export destinations must not overwrite the source database.');
}
for (const destination of [backupPath, exportPath]) {
  try { await access(destination); throw new Error(`Refusing to overwrite existing file: ${destination}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
await mkdir(path.dirname(path.resolve(backupPath)), { recursive: true });
const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
try { await source.backup(backupPath); } finally { source.close(); }
const snapshot = new Database(backupPath, { readonly: true, fileMustExist: true });
try {
  const tableNames = snapshot.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => name);
  const records = [];
  const counts = {};
  for (const table of tableNames) {
    const rows = snapshot.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all();
    counts[table] = rows.length;
    for (const [index, row] of rows.entries()) {
      const key = String(row.user_id ?? row.workspace_id ?? row.session_id ?? row.mandate_id ?? row.proposal_id ?? row.evaluation_id ?? row.id ?? index);
      const payload = JSON.stringify(row);
      records.push({ source_table: table, source_key: key, payload: row,
        payload_sha256: createHash('sha256').update(payload).digest('hex'), owner_status: 'unmapped' });
    }
  }
  const output = { format: 'mandateguard-legacy-sqlite-v1', source_database: path.basename(sourcePath),
    backed_up_to: path.resolve(backupPath), exported_at: new Date().toISOString(), counts, records };
  await mkdir(path.dirname(path.resolve(exportPath)), { recursive: true });
  await writeFile(exportPath, `${JSON.stringify(output, null, 2)}\n`, { flag: 'wx' });
  console.log(JSON.stringify({ backup: path.resolve(backupPath), export: path.resolve(exportPath), counts }, null, 2));
} finally { snapshot.close(); }
