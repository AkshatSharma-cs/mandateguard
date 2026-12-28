import { readdirSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
const directory = resolve(root, 'server/test');

export const suites = {
  offline: [
    'approval-snapshot.unit.test.js', 'audit-verify.unit.test.js', 'checkout-boundary.unit.test.js', 'discovery-api.test.js',
    'ranking.test.js', 'demo-discovery.test.js', 'batch3-corrections.test.js',
    'evidence-freshness.test.js', 'evidence-runtime.unit.test.js', 'extractor.test.js', 'llm-adapters.test.js',
    'llm-reliability.test.js', 'mandate-price-semantics.test.js', 'mandateParser.test.js', 'money.test.js',
    'openapi.test.js', 'payments.route.test.js', 'paypal-simulation.test.js', 'paypal-sandbox-config.test.js', 'policy.test.js',
    'postgres-config.test.js', 'product-provenance.test.js', 'productUrl.test.js', 'run.test.js', 'sanitize.test.js', 'shopify-discovery.test.js',
    'trust-registry-policy.test.js', 'v3-mandate-policy.test.js', 'verify.test.js',
  ],
  sqlite: ['legacy-export.test.js'],
  postgres: [
    'provenance-tenant.integration.test.js', 'registry-runtime.integration.test.js',
    'migrations.integration.test.js', 'persistence.integration.test.js', 'postgres.integration.test.js',
    'purchase-authorization.integration.test.js', 'auth.test.js', 'audit.test.js', 'checkout-boundary.test.js',
    'profiles.test.js', 'live-pipeline.test.js', 'legacy-import.integration.test.js',
  ],
};

// Test files use a .test or .spec suffix. Helpers are excluded.
export function validateSuites() {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(test|spec)\.[cm]?[jt]s$/.test(entry.name))
    .map(entry => relative(directory, resolve(entry.parentPath ?? entry.path, entry.name)).split(sep).join('/'));
  const discovered = new Set(files);
  const owners = new Map();
  const problems = [];
  for (const [runner, names] of Object.entries(suites)) {
    for (const name of names) {
      if (!discovered.has(name)) problems.push(`Unknown suite in ${runner}: ${name}`);
      if (owners.has(name)) problems.push(`Duplicate suite in ${owners.get(name)} and ${runner}: ${name}`);
      owners.set(name, runner);
    }
  }
  for (const name of files.sort()) {
    if (!owners.has(name)) problems.push(`Unassigned suite: ${name}`);
  }
  if (problems.length) throw new Error(problems.join('\n'));
}

export function suitePaths(runner) {
  return suites[runner].map(name => `server/test/${name}`);
}
