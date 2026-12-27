import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createDatabase, createPool } from '../server/src/db.js';
import { createRegistryAdmin } from '../server/src/db/trustRegistryRepository.js';

export function platformRegistry(database) {
  return createRegistryAdmin(database, async () => {
    const { rows } = await database.query(`SELECT current_user AS actor FROM pg_roles
      WHERE rolname=current_user AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls
      AND NOT has_schema_privilege(current_schema(),'CREATE')
      AND has_table_privilege('website_registry','INSERT') AND has_table_privilege('seller_registry','INSERT')
      AND NOT has_table_privilege('proposals','INSERT')`);
    return rows[0]?.actor;
  });
}

async function main([action, kind, key, version, file]) {
  if (!process.env.REGISTRY_DATABASE_URL) throw new Error('Missing writer connection');
  const database = createDatabase(createPool({ connectionString: process.env.REGISTRY_DATABASE_URL }));
  try {
    const admin = platformRegistry(database);
    if (action === 'history') return await admin.history(kind, key);
    if (action === 'status') {
      const head = await admin.read(kind, key);
      if (!head) return null;
      const column = kind === 'website' ? 'website_registry_key' : 'seller_registry_key';
      const bindings = await database.query('SELECT host, provider, provider_seller_id, website_registry_version, seller_registry_version FROM registry_runtime WHERE ' + column + '=$1', [key]);
      return { head, eligible_bindings: bindings.rows };
    }
    if (!['create', 'renew', 'supersede', 'revoke'].includes(action)) throw new Error('Invalid action');
    const evidence = JSON.parse(await readFile(file, 'utf8'));
    if (action === 'create' && version === '0') return await admin.create(kind, key, evidence);
    if (action === 'create') throw new Error('Invalid version');
    return await admin[action](kind, key, Number(version), evidence);
  } finally { await database.close(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error('Registry operation refused', error.code ?? 'Check authority, evidence and version'); process.exitCode = 1; }
}
