import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Pool } from 'pg';
import { root, suitePaths, validateSuites } from './server-test-suites.js';

validateSuites();

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString) {
  console.error('PostgreSQL integration tests require TEST_DATABASE_URL. No fallback to DATABASE_URL is allowed.');
  process.exit(2);
}
if (process.env.NODE_ENV === 'production') {
  console.error('Refusing integration tests while NODE_ENV=production.');
  process.exit(2);
}
let parsed;
try { parsed = new URL(connectionString); } catch {
  console.error('TEST_DATABASE_URL must be a valid PostgreSQL URL.');
  process.exit(2);
}
const expectedDatabase = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
if (!/(^|[_-])test([_-]|$)|testing/i.test(expectedDatabase)) {
  console.error('Refusing integration tests: TEST_DATABASE_URL database name must contain a standalone "test" marker (for example mandateguard_test).');
  process.exit(2);
}
const sslMode = process.env.PGSSLMODE ?? 'verify-full';
const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000,
  ssl: sslMode === 'disable' ? false : { rejectUnauthorized: sslMode === 'verify-full' } });
const schema = `mg_test_${randomUUID().replaceAll('-', '')}`;
let status = 1;
let schemaCreated = false;
try {
  const result = await pool.query('SELECT current_database() AS database');
  if (result.rows[0].database !== expectedDatabase || !/(^|[_-])test([_-]|$)|testing/i.test(result.rows[0].database)) {
    console.error('Refusing integration tests: PostgreSQL database identity did not match TEST_DATABASE_URL.');
    status = 2;
  } else {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    schemaCreated = true;
    const isolatedUrl = new URL(connectionString);
    isolatedUrl.searchParams.set('options', `-c search_path=${schema}`);
    console.log(`Using isolated PostgreSQL test schema in database: ${expectedDatabase}`);
    const child = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...(process.argv.includes('--registry-roles') ? ['scripts/check-registry-roles.js'] : suitePaths('postgres'))], {
      cwd: root, stdio: 'inherit', timeout: 600_000,
      env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: isolatedUrl.toString(), TEST_DATABASE_URL: connectionString },
    });
    status = child.status ?? 1;
    if (child.error) { console.error(`Could not start PostgreSQL tests: ${child.error.message}`); status = 1; }
  }
} catch (error) {
  const code = String(error?.code ?? error?.name ?? 'unknown');
  const reason = ({ '28P01': 'PostgreSQL rejected the username or password.', '3D000': 'The named test database does not exist.',
    '42501': 'The PostgreSQL role lacks permission to create and drop schemas.', ECONNREFUSED: 'No PostgreSQL listener accepted the connection.',
    ENOTFOUND: 'The PostgreSQL host could not be resolved.', 'SELF_SIGNED_CERT_IN_CHAIN': 'TLS certificate verification failed.' })[code]
    ?? `Connection/setup failed (safe error code: ${code}).`;
  console.error(`Could not prepare or connect to TEST_DATABASE_URL; integration tests were not run. ${reason}`);
  status = 2;
} finally {
  try { if (schemaCreated) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
  catch { console.error('Failed to remove the isolated generated PostgreSQL test schema.'); status = 1; }
  await pool.end();
}
process.exit(status);
