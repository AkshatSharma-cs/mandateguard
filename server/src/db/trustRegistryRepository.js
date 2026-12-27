import { domainToASCII } from 'node:url';
import { createAudit } from '../audit.js';
import { currentUserId } from '../requestContext.js';

const websiteIdentity = ['host', 'operator_id', 'listing_type'];
const sellerIdentity = ['provider', 'provider_seller_id', 'seller_id', 'website_key'];
const timestamps = ['observed_at', 'verified_at', 'review_at', 'expires_at'];

function table(kind) {
  if (kind === 'website' || kind === 'seller') return kind + '_registry';
  throw new TypeError('Unknown registry');
}

function conflict() {
  throw Object.assign(new Error('Registry version conflict'), { code: 'REGISTRY_CONFLICT' });
}

function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
    || !Number.isFinite(Date.parse(value))) throw new TypeError('Expected a UTC timestamp');
  const date = new Date(value);
  if (date.toISOString().slice(0, 19) !== value.slice(0, 19)) throw new TypeError('Invalid UTC date');
  return date;
}

async function read(tx, kind, key, version) {
  const values = [key];
  if (version !== undefined) values.push(version);
  const result = await tx.query(`SELECT * FROM ${table(kind)} WHERE registry_key = $1
    ${version === undefined ? '' : 'AND version = $2'} ORDER BY version DESC LIMIT 1`, values);
  return result.rows[0] ?? null;
}

// Runtime connections need SELECT on the eligibility view only.
export async function resolveRegistry(database, { scope, host, provider, provider_seller_id }) {
  const result = await database.query(`SELECT * FROM registry_eligibility
    WHERE scope=$1 AND host=$2 AND provider=$3 AND provider_seller_id=$4`,
  [scope, host, provider, provider_seller_id]);
  return result.rows[0] ?? null;
}

// Construct only in a privileged process with a separate database connection and a
// trusted platform identity resolver. Never accept authority from the proposed record.
export function createRegistryAdmin(database, authorize) {
  const audit = createAudit(database);
  async function authority() {
    if (currentUserId() != null || typeof authorize !== 'function') throw new Error('Platform authority required');
    const actor = await authorize();
    if (typeof actor !== 'string' || !actor.trim()) throw new Error('Platform authority required');
    return actor;
  }

  async function append(kind, action, key, expectedVersion, evidence) {
    const registry = table(kind);
    const actor = await authority();
    if (typeof key !== 'string' || !key.trim()) throw new TypeError('Invalid registry key');
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 ||
      (action === 'create') !== (expectedVersion === 0)) conflict();
    return database.transaction(async tx => {
      // A transaction lock also protects a key before its first version exists.
      const lock = (type, id) => tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['registry:' + type + ':' + id]);
      await lock(kind, key);
      const prior = await read(tx, kind, key);
      if ((prior?.version ?? 0) !== expectedVersion) conflict();
      const row = {
        registry_key: key, version: expectedVersion + 1, scope: Object.hasOwn(evidence, 'scope') ? evidence.scope : prior?.scope,
        previous_version: prior?.version ?? null,
        supersedes_version: action === 'supersede' ? prior.version : null,
        status: action === 'revoke' ? 'revoked' : 'verified', action, authority: actor,
        verification_source: evidence.verification_source, source_class: evidence.source_class,
        evidence_ref: evidence.evidence_ref, evidence_hash: evidence.evidence_hash,
      };
      for (const field of kind === 'website' ? websiteIdentity : sellerIdentity) {
        row[field] = Object.hasOwn(evidence, field) ? evidence[field] : prior?.[field];
        if (typeof row[field] !== 'string' || !row[field].trim()) throw new TypeError('Invalid ' + field);
      }
      if (kind === 'website') {
        if (typeof row.host !== 'string' || domainToASCII(row.host) !== row.host) throw new TypeError('Invalid canonical host');
      } else {
        row.website_version = action === 'revoke' ? prior.website_version : evidence.website_version;
        if (!Number.isSafeInteger(row.website_version) || row.website_version < 1) throw new TypeError('Invalid website version');
        await lock('website', row.website_key);
      }
      for (const field of timestamps) row[field] = action === 'revoke' ? prior[field] : instant(evidence[field]);

      const event = await audit.append({ actor, event_type: 'REGISTRY_CHANGE',
        payload: { registry, record: JSON.parse(JSON.stringify(row)) } }, tx);
      row.audit_id = event.id;
      const columns = Object.keys(row);
      const result = await tx.query(`INSERT INTO ${registry} (${columns.join(', ')})
        VALUES (${columns.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING *`, Object.values(row));
      return result.rows[0];
    });
  }

  return {
    async history(kind, key) {
      await authority();
      return (await database.query(`SELECT * FROM ${table(kind)} WHERE registry_key=$1 ORDER BY version DESC`, [key])).rows;
    },
    async read(kind, key, version) {
      await authority();
      return read(database, kind, key, version);
    },
    create: (kind, key, evidence) => append(kind, 'create', key, 0, evidence),
    renew: (kind, key, expected, evidence) => append(kind, 'renew', key, expected, evidence),
    revoke: (kind, key, expected, evidence) => append(kind, 'revoke', key, expected, evidence),
    supersede: (kind, key, expected, evidence) => append(kind, 'supersede', key, expected, evidence),
  };
}
