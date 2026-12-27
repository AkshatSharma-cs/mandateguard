// PostgreSQL-only runtime repository. SQLite is intentionally confined to the legacy export tool.
import { Pool } from 'pg';
import config from './config.js';
import { currentUserId } from './requestContext.js';

export function createPool({ connectionString = config.DATABASE_URL, max = config.PG_POOL_MAX,
  idleTimeoutMillis = config.PG_IDLE_TIMEOUT_MS, connectionTimeoutMillis = config.PG_CONNECTION_TIMEOUT_MS } = {}) {
  const ssl = config.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: config.PGSSLMODE === 'verify-full' };
  return new Pool({ connectionString, max, idleTimeoutMillis, connectionTimeoutMillis, ssl, application_name: 'mandateguard' });
}

export async function withTransaction(pool, callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* retain the operation error */ }
    throw error;
  } finally { client.release(); }
}

const pool = createPool();
export function createDatabase(databasePool = createPool()) {
  if (!databasePool || typeof databasePool.query !== 'function' || typeof databasePool.connect !== 'function')
    throw new TypeError('createDatabase requires a PostgreSQL pool; SQLite paths are not supported.');
  return { query: (...args) => databasePool.query(...args), transaction: (callback) => withTransaction(databasePool, callback),
    close: () => databasePool.end(), pool: databasePool };
}
export const db = createDatabase(pool);
export { pool };

const parse = (value) => typeof value === 'string' ? JSON.parse(value) : value;
const owner = (explicit, record) => currentUserId() ?? explicit ?? record?.owner_id;
const asJson = (value) => JSON.stringify(value);

export function normalizeMandate(mandate) {
  if (!mandate || typeof mandate !== 'object') return mandate;
  return { ...mandate, kind: mandate.kind ?? 'task', parent_profile_id: mandate.parent_profile_id ?? null,
    is_default: mandate.is_default ?? false, confirmed_by: mandate.confirmed_by ?? null,
    item_query: Object.hasOwn(mandate, 'item_query') ? mandate.item_query : (mandate.original_instruction || null),
    category_terms: Array.isArray(mandate.category_terms) ? mandate.category_terms : (mandate.item_category ? [mandate.item_category] : []) };
}

export const PURCHASE_RELEVANT_MANDATE_FIELDS = Object.freeze([
  'status',
  'max_unit_price_cents',
  'max_total_cents',
  'quantity_max',
  'currency',
  'allowed_merchant_ids',
  'allowed_domains',
  'allow_bundles',
  'allow_addons',
  'require_first_party',
  'item_category',
  'item_query',
  'category_terms',
  'expires_at',
]);

function canonicalFieldValue(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalFieldValue).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalFieldValue(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function hasPurchaseRelevantChange(previous, next) {
  if (!previous || !next) return true;
  return PURCHASE_RELEVANT_MANDATE_FIELDS.some(
    (field) => canonicalFieldValue(previous[field]) !== canonicalFieldValue(next[field]),
  );
}

const IMMUTABLE_MANDATE_UPDATE_KEYS = new Set(['mandate_id', 'owner_id', 'version', 'kind', 'created_at']);

export async function updateMandateVersioned(mandateId, patch, { expectedVersion, ownerId, database = db, now = new Date() } = {}) {
  const scoped = owner(ownerId);
  if (!scoped) throw new Error('An authenticated owner is required to update a mandate.');
  const run = async (tx) => {
    const existingResult = await tx.query(
      'SELECT version, json, owner_id FROM mandates WHERE mandate_id=$1 AND owner_id=$2 FOR UPDATE',
      [mandateId, scoped],
    );
    if (!existingResult.rowCount) {
      throw Object.assign(new Error('Mandate not found.'), { code: 'MANDATE_NOT_FOUND', status: 404 });
    }
    const row = existingResult.rows[0];
    const previous = normalizeMandate(parse(row.json));
    const currentVersion = Number(row.version);
    if (expectedVersion !== undefined && currentVersion !== Number(expectedVersion)) {
      throw Object.assign(
        new Error(`Mandate version conflict: expected ${expectedVersion}, current version is ${currentVersion}.`),
        { code: 'MANDATE_VERSION_CONFLICT', status: 409, current_version: currentVersion },
      );
    }
    const safePatch = {};
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (!IMMUTABLE_MANDATE_UPDATE_KEYS.has(key)) safePatch[key] = value;
    }
    const candidate = normalizeMandate({ ...previous, ...safePatch, mandate_id: previous.mandate_id, owner_id: scoped });
    const versionChanged = hasPurchaseRelevantChange(previous, candidate);
    const nextVersion = versionChanged ? currentVersion + 1 : currentVersion;
    const updatedAt = (now instanceof Date ? now : new Date(now)).toISOString();
    const next = { ...candidate, version: nextVersion, updated_at: updatedAt };
    const updated = await tx.query(
      `UPDATE mandates SET version=$1,status=$2,json=$3::jsonb,updated_at=$4
       WHERE mandate_id=$5 AND owner_id=$6 AND version=$7 RETURNING json`,
      [nextVersion, next.status, asJson(next), updatedAt, mandateId, scoped, currentVersion],
    );
    if (!updated.rowCount) {
      throw Object.assign(new Error('Mandate was modified concurrently.'), { code: 'MANDATE_VERSION_CONFLICT', status: 409 });
    }
    if (versionChanged) {
      // Invalidate any unconsumed active approvals bound to older mandate versions.
      await tx.query(
        `UPDATE approval_states st
         SET status='INVALIDATED', revocation_reason='MANDATE_VERSION_CHANGED', version=st.version+1, updated_at=$1
         FROM purchase_approvals pa
         WHERE st.approval_id = pa.approval_id
           AND pa.mandate_id = $2
           AND pa.owner_id = $3
           AND pa.mandate_version < $4
           AND st.status = 'ACTIVE'`,
        [updatedAt, mandateId, scoped, nextVersion],
      );
    }
    return { mandate: normalizeMandate(parse(updated.rows[0].json)), previous, versionChanged,
      previousVersion: currentVersion, newVersion: nextVersion };
  };
  return typeof database.transaction === 'function' ? database.transaction(run) : run(database);
}

export async function saveMandate(mandate, database = db) {
  const normalized = normalizeMandate({ ...mandate, owner_id: owner(mandate?.owner_id) });
  if (!normalized.owner_id) throw new Error('An authenticated owner is required to save a mandate.');
  const now = normalized.updated_at ?? new Date().toISOString();
  const result = await database.query(`INSERT INTO mandates(mandate_id,version,status,owner_id,json,updated_at)
    VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT(mandate_id) DO UPDATE SET version=EXCLUDED.version,status=EXCLUDED.status,
    owner_id=EXCLUDED.owner_id,json=EXCLUDED.json,updated_at=EXCLUDED.updated_at WHERE mandates.owner_id=EXCLUDED.owner_id RETURNING mandate_id`,
  [normalized.mandate_id, normalized.version, normalized.status, normalized.owner_id, asJson(normalized), now]);
  if (!result.rowCount) throw Object.assign(new Error('Mandate ownership conflict.'), { code: 'OWNER_CONFLICT' });
  return normalized;
}
export async function getMandate(id, database = db, ownerId) {
  const scoped = owner(ownerId);
  const result = scoped ? await database.query('SELECT json FROM mandates WHERE mandate_id=$1 AND owner_id=$2', [id, scoped])
    : await database.query('SELECT json FROM mandates WHERE mandate_id=$1', [id]);
  return result.rows[0] ? normalizeMandate(parse(result.rows[0].json)) : null;
}
export async function listMandates({ status, owner_id } = {}, database = db) {
  const scoped = owner(owner_id);
  const result = await database.query(`SELECT json FROM mandates WHERE ($1::text IS NULL OR status=$1)
    AND ($2::uuid IS NULL OR owner_id=$2) ORDER BY updated_at DESC`, [status ?? null, scoped ?? null]);
  return result.rows.map((row) => normalizeMandate(parse(row.json)));
}
export async function saveProposal(proposal, database = db) {
  const mandate = proposal.owner_id ? null : await getMandate(proposal.mandate_id, database);
  const version = Number.isInteger(proposal.version) && proposal.version > 0 ? proposal.version : 1;
  proposal = { ...proposal, version, owner_id: owner(proposal.owner_id, mandate) };
  if (!proposal.owner_id) throw new Error('An authenticated owner is required to save a proposal.');
  const result = await database.query(`INSERT INTO proposals(proposal_id,mandate_id,mandate_version,version,owner_id,status,source,paypal_order_id,json,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10) ON CONFLICT(proposal_id) DO UPDATE SET mandate_id=EXCLUDED.mandate_id,
    mandate_version=EXCLUDED.mandate_version,version=EXCLUDED.version,owner_id=EXCLUDED.owner_id,status=EXCLUDED.status,source=EXCLUDED.source,
    paypal_order_id=EXCLUDED.paypal_order_id,json=EXCLUDED.json WHERE proposals.owner_id=EXCLUDED.owner_id RETURNING proposal_id`, [proposal.proposal_id, proposal.mandate_id, proposal.mandate_version,
    version, proposal.owner_id, proposal.status, proposal.source, proposal.paypal_order_id ?? null, asJson(proposal), proposal.created_at ?? new Date().toISOString()]);
  if (!result.rowCount) throw Object.assign(new Error('Proposal ownership conflict.'), { code: 'OWNER_CONFLICT' });
  return proposal;
}
export async function getProposal(id, database = db, ownerId) {
  const scoped = owner(ownerId);
  const r = scoped ? await database.query('SELECT json FROM proposals WHERE proposal_id=$1 AND owner_id=$2', [id, scoped])
    : await database.query('SELECT json FROM proposals WHERE proposal_id=$1', [id]);
  return r.rows[0] ? parse(r.rows[0].json) : null;
}
export async function saveEvaluation(evaluation, database = db) {
  const mandate = evaluation.owner_id ? null : await getMandate(evaluation.mandate_id, database);
  evaluation = { ...evaluation, owner_id: owner(evaluation.owner_id, mandate) };
  if (!evaluation.owner_id) throw new Error('An authenticated owner is required to save an evaluation.');
  const result = await database.query(`INSERT INTO evaluations(evaluation_id,mandate_id,owner_id,decision,json,created_at)
    VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT(evaluation_id) DO UPDATE SET mandate_id=EXCLUDED.mandate_id,
    owner_id=EXCLUDED.owner_id,decision=EXCLUDED.decision,json=EXCLUDED.json WHERE evaluations.owner_id=EXCLUDED.owner_id RETURNING evaluation_id`, [evaluation.evaluation_id, evaluation.mandate_id,
    evaluation.owner_id, evaluation.decision, asJson(evaluation), evaluation.created_at ?? new Date().toISOString()]);
  if (!result.rowCount) throw Object.assign(new Error('Evaluation ownership conflict.'), { code: 'OWNER_CONFLICT' });
  return evaluation;
}
export async function getEvaluation(id, database = db, ownerId) {
  const scoped = owner(ownerId);
  const r = scoped ? await database.query('SELECT json FROM evaluations WHERE evaluation_id=$1 AND owner_id=$2', [id, scoped])
    : await database.query('SELECT json FROM evaluations WHERE evaluation_id=$1', [id]);
  return r.rows[0] ? parse(r.rows[0].json) : null;
}
export async function listCapturedSkus(mandateId, database = db, ownerId) {
  const scoped = owner(ownerId);
  const r = scoped ? await database.query("SELECT json FROM proposals WHERE mandate_id=$1 AND owner_id=$2 AND status='CAPTURED'", [mandateId, scoped])
    : await database.query("SELECT json FROM proposals WHERE mandate_id=$1 AND status='CAPTURED'", [mandateId]);
  return r.rows.flatMap(({ json }) => parse(json).items ?? []).map((item) => item.sku);
}
export async function reserveCapture(proposalId, ownerId, database = db) {
  const scoped = owner(ownerId);
  const r = scoped ? await database.query("UPDATE proposals SET status='CAPTURE_PENDING',json=jsonb_set(json,'{status}','\"CAPTURE_PENDING\"'::jsonb) WHERE proposal_id=$1 AND owner_id=$2 AND status='ORDER_CREATED' RETURNING proposal_id", [proposalId, scoped])
    : await database.query("UPDATE proposals SET status='CAPTURE_PENDING',json=jsonb_set(json,'{status}','\"CAPTURE_PENDING\"'::jsonb) WHERE proposal_id=$1 AND status='ORDER_CREATED' RETURNING proposal_id", [proposalId]);
  return r.rowCount === 1;
}
let nextRateLimitPruneAt = 0;
export async function consumeRateLimit(bucketKey, { limit, windowMs, now = Date.now(), database = db } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(windowMs) || windowMs < 1 || !Number.isSafeInteger(now) || !bucketKey)
    throw new TypeError('A rate-limit key, positive limit, window, and timestamp are required.');
  if (now >= nextRateLimitPruneAt) {
    nextRateLimitPruneAt = now + 5 * 60_000;
    await database.query('DELETE FROM rate_limit_buckets WHERE expires_at <= to_timestamp($1/1000.0)', [now]);
  }
  const result = await database.query(`INSERT INTO rate_limit_buckets(bucket_key,window_start,count,expires_at)
    VALUES($1,to_timestamp($2/1000.0),1,to_timestamp(($2+$3)/1000.0))
    ON CONFLICT(bucket_key) DO UPDATE SET
      count=CASE WHEN rate_limit_buckets.window_start + ($3 * interval '1 millisecond') <= to_timestamp($2/1000.0) THEN 1 ELSE rate_limit_buckets.count+1 END,
      window_start=CASE WHEN rate_limit_buckets.window_start + ($3 * interval '1 millisecond') <= to_timestamp($2/1000.0) THEN to_timestamp($2/1000.0) ELSE rate_limit_buckets.window_start END,
      expires_at=CASE WHEN rate_limit_buckets.window_start + ($3 * interval '1 millisecond') <= to_timestamp($2/1000.0) THEN to_timestamp(($2+$3)/1000.0) ELSE rate_limit_buckets.expires_at END
    RETURNING count,window_start`, [bucketKey, now, windowMs]);
  const row = result.rows[0];
  const windowStart = new Date(row.window_start).getTime();
  const retry = Math.max(0, windowStart + windowMs - now);
  return Number(row.count) <= limit ? { allowed: true, remaining: limit - Number(row.count), retry_after_ms: retry }
    : { allowed: false, retry_after_ms: retry };
}
