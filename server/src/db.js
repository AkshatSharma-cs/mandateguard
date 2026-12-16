// server/src/db.js
import Database from 'better-sqlite3';
import config from './config.js';
import { currentUserId } from './requestContext.js';

export function initializeDatabase(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS mandates (
      mandate_id TEXT PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL,
      owner_id TEXT NOT NULL DEFAULT 'local-user', json TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proposals (
      proposal_id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL, mandate_version INTEGER NOT NULL,
      owner_id TEXT NOT NULL DEFAULT 'local-user', status TEXT NOT NULL, source TEXT NOT NULL, paypal_order_id TEXT,
      json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS evaluations (
      evaluation_id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL, owner_id TEXT NOT NULL DEFAULT 'local-user', decision TEXT NOT NULL,
      json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor TEXT NOT NULL,
      event_type TEXT NOT NULL, owner_id TEXT, mandate_id TEXT, proposal_id TEXT, payload TEXT NOT NULL,
      prev_hash TEXT NOT NULL, hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      user_id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      workspace_id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'personal', created_at TEXT NOT NULL,
      UNIQUE(owner_user_id, kind)
    );
    CREATE TABLE IF NOT EXISTS workspace_members (
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('OWNER','ADMIN','MEMBER','APPROVER')),
      created_at TEXT NOT NULL, PRIMARY KEY(workspace_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE, csrf_hash TEXT NOT NULL,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT, last_seen_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rate_limit_buckets (
      bucket_key TEXT PRIMARY KEY, window_start INTEGER NOT NULL,
      count INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_expiry ON auth_sessions(user_id, expires_at);
  `);
  for (const [table, column, definition] of [
    ['mandates', 'owner_id', "TEXT NOT NULL DEFAULT 'local-user'"],
    ['proposals', 'owner_id', "TEXT NOT NULL DEFAULT 'local-user'"],
    ['evaluations', 'owner_id', "TEXT NOT NULL DEFAULT 'local-user'"],
    ['audit_events', 'owner_id', 'TEXT'],
  ]) ensureColumn(database, table, column, definition);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_mandates_owner_status ON mandates(owner_id, status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_proposals_owner_created ON proposals(owner_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_evaluations_owner_created ON evaluations(owner_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_owner_id ON audit_events(owner_id, id);`);
  // Backfill ownership metadata without deleting existing local records.
  database.exec(`UPDATE mandates SET owner_id = COALESCE(json_extract(json, '$.owner_id'), owner_id);
    UPDATE proposals SET owner_id = COALESCE(json_extract(json, '$.owner_id'),
      (SELECT owner_id FROM mandates WHERE mandates.mandate_id = proposals.mandate_id), owner_id);
    UPDATE evaluations SET owner_id = COALESCE(json_extract(json, '$.owner_id'),
      (SELECT owner_id FROM mandates WHERE mandates.mandate_id = evaluations.mandate_id), owner_id);`);
  return database;
}

function ensureColumn(database, table, column, definition) {
  const columns = database.pragma(`table_info(${table})`);
  if (!columns.some((entry) => entry.name === column)) database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function createDatabase(path = config.DB_PATH) {
  return initializeDatabase(new Database(path));
}

export const db = createDatabase();

export function normalizeMandate(mandate) {
  if (!mandate || typeof mandate !== 'object') return mandate;
  return {
    ...mandate,
    kind: mandate.kind ?? 'task',
    parent_profile_id: mandate.parent_profile_id ?? null,
    is_default: mandate.is_default ?? false,
    confirmed_by: mandate.confirmed_by ?? null,
    item_query: Object.hasOwn(mandate, 'item_query') ? mandate.item_query : (mandate.original_instruction || null),
    category_terms: Array.isArray(mandate.category_terms) ? mandate.category_terms : (mandate.item_category ? [mandate.item_category] : []),
  };
}

export function saveMandate(mandate, database = db) {
  const normalized = normalizeMandate({ ...mandate, owner_id: currentUserId() ?? mandate.owner_id ?? 'local-user' });
  const id = normalized.mandate_id;
  database.prepare(`INSERT INTO mandates(mandate_id, version, status, owner_id, json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(mandate_id) DO UPDATE SET
    version=excluded.version, status=excluded.status, owner_id=excluded.owner_id, json=excluded.json, updated_at=excluded.updated_at`)
    .run(id, normalized.version, normalized.status, normalized.owner_id ?? 'local-user', JSON.stringify(normalized), normalized.updated_at ?? new Date().toISOString());
  return normalized;
}

export function getMandate(mandateId, database = db, ownerId) {
  ownerId ??= currentUserId();
  const row = ownerId === undefined
    ? database.prepare('SELECT json FROM mandates WHERE mandate_id = ?').get(mandateId)
    : database.prepare('SELECT json FROM mandates WHERE mandate_id = ? AND owner_id = ?').get(mandateId, ownerId);
  return row ? normalizeMandate(JSON.parse(row.json)) : null;
}

export function listMandates({ status, owner_id } = {}, database = db) {
  const filters = [];
  const params = {};
  owner_id ??= currentUserId();
  if (status) { filters.push('status = @status'); params.status = status; }
  if (owner_id !== undefined) { filters.push('owner_id = @owner_id'); params.owner_id = owner_id; }
  const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
  const rows = database.prepare(`SELECT json FROM mandates${where} ORDER BY updated_at DESC`).all(params);
  return rows.map(({ json }) => normalizeMandate(JSON.parse(json)));
}

export function saveProposal(proposal, database = db) {
  proposal = { ...proposal, owner_id: currentUserId() ?? proposal.owner_id ?? getMandate(proposal.mandate_id, database)?.owner_id ?? 'local-user' };
  database.prepare(`INSERT INTO proposals(proposal_id, mandate_id, mandate_version, owner_id, status, source, paypal_order_id, json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(proposal_id) DO UPDATE SET
    mandate_id=excluded.mandate_id, mandate_version=excluded.mandate_version, owner_id=excluded.owner_id, status=excluded.status,
    source=excluded.source, paypal_order_id=excluded.paypal_order_id, json=excluded.json`)
    .run(proposal.proposal_id, proposal.mandate_id, proposal.mandate_version, proposal.owner_id ?? 'local-user', proposal.status,
      proposal.source, proposal.paypal_order_id ?? null, JSON.stringify(proposal), proposal.created_at ?? new Date().toISOString());
  return proposal;
}

export function getProposal(proposalId, database = db, ownerId) {
  ownerId ??= currentUserId();
  const row = ownerId === undefined
    ? database.prepare('SELECT json FROM proposals WHERE proposal_id = ?').get(proposalId)
    : database.prepare('SELECT json FROM proposals WHERE proposal_id = ? AND owner_id = ?').get(proposalId, ownerId);
  return row ? JSON.parse(row.json) : null;
}

export function saveEvaluation(evaluation, database = db) {
  evaluation = { ...evaluation, owner_id: currentUserId() ?? evaluation.owner_id ?? getMandate(evaluation.mandate_id, database)?.owner_id ?? 'local-user' };
  database.prepare(`INSERT INTO evaluations(evaluation_id, mandate_id, owner_id, decision, json, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(evaluation_id) DO UPDATE SET
    mandate_id=excluded.mandate_id, owner_id=excluded.owner_id, decision=excluded.decision, json=excluded.json`)
    .run(evaluation.evaluation_id, evaluation.mandate_id, evaluation.owner_id ?? 'local-user', evaluation.decision,
      JSON.stringify(evaluation), evaluation.created_at ?? new Date().toISOString());
  return evaluation;
}

export function getEvaluation(evaluationId, database = db, ownerId) {
  ownerId ??= currentUserId();
  const row = ownerId === undefined
    ? database.prepare('SELECT json FROM evaluations WHERE evaluation_id = ?').get(evaluationId)
    : database.prepare('SELECT json FROM evaluations WHERE evaluation_id = ? AND owner_id = ?').get(evaluationId, ownerId);
  return row ? JSON.parse(row.json) : null;
}

export function listCapturedSkus(mandateId, database = db, ownerId) {
  ownerId ??= currentUserId();
  const rows = ownerId === undefined
    ? database.prepare("SELECT json FROM proposals WHERE mandate_id = ? AND status = 'CAPTURED'").all(mandateId)
    : database.prepare("SELECT json FROM proposals WHERE mandate_id = ? AND owner_id = ? AND status = 'CAPTURED'").all(mandateId, ownerId);
  return rows.flatMap(({ json }) => JSON.parse(json).items ?? []).map((item) => item.sku);
}

export function reserveCapture(proposalId, ownerId) {
  ownerId ??= currentUserId();
  return ownerId === undefined
    ? db.prepare("UPDATE proposals SET status = 'CAPTURE_PENDING' WHERE proposal_id = ? AND status = 'ORDER_CREATED'").run(proposalId).changes === 1
    : db.prepare("UPDATE proposals SET status = 'CAPTURE_PENDING' WHERE proposal_id = ? AND owner_id = ? AND status = 'ORDER_CREATED'").run(proposalId, ownerId).changes === 1;
}

export function consumeRateLimit(bucketKey, { limit, windowMs, now = Date.now(), database = db } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(windowMs) || windowMs < 1
    || !Number.isSafeInteger(now) || typeof bucketKey !== 'string' || !bucketKey) {
    throw new TypeError('A rate-limit key, positive limit, window, and timestamp are required.');
  }
  return database.transaction(() => {
    database.prepare('DELETE FROM rate_limit_buckets WHERE expires_at <= ?').run(now);
    const current = database.prepare('SELECT window_start, count FROM rate_limit_buckets WHERE bucket_key = ?').get(bucketKey);
    if (current && now < current.window_start + windowMs) {
      if (current.count >= limit) {
        return { allowed: false, retry_after_ms: Math.max(0, current.window_start + windowMs - now) };
      }
      database.prepare('UPDATE rate_limit_buckets SET count = count + 1 WHERE bucket_key = ?').run(bucketKey);
      return { allowed: true, remaining: limit - current.count - 1, retry_after_ms: current.window_start + windowMs - now };
    }
    database.prepare(`INSERT INTO rate_limit_buckets(bucket_key, window_start, count, expires_at)
      VALUES (?, ?, 1, ?) ON CONFLICT(bucket_key) DO UPDATE SET
      window_start=excluded.window_start, count=1, expires_at=excluded.expires_at`)
      .run(bucketKey, now, now + windowMs);
    return { allowed: true, remaining: limit - 1, retry_after_ms: windowMs };
  }).immediate();
}
