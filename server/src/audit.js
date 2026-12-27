// Tamper-evident, integrity-verifiable per-chain hash-chained audit trail.
// Uses per-user chain partitions (`user:<uuid>`) and a `system` chain to avoid
// a single global advisory lock while preserving strict chronological order
// within each chain. Legacy global-chain records (chain_version = 1) are
// preserved and verified separately.
//
// Security note: Hash chaining makes historical tampering, deletion, gaps, and
// reordering detectable. It is tamper-evident, not absolutely tamper-proof
// against an attacker with unrestricted database access and signing keys.
import { createHash } from 'node:crypto';
import { db as defaultDb } from './db.js';
import { currentUserId } from './requestContext.js';

function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') return JSON.stringify(Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null);
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonical(item))).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return 'null';
}

const digest = (previous, fields) => createHash('sha256').update(previous + canonical(fields)).digest('hex');
// PostgreSQL `jsonb` columns are already decoded by `pg` into JS values (including plain strings).
// Calling JSON.parse() on a string returned from jsonb throws on non-JSON strings like "tampered"
// and corrupts numeric strings like "123".
const payloadValueFromRow = (value) => value;
const chainIdForOwner = (ownerId) => (ownerId ? `user:${ownerId.toLowerCase()}` : 'application');

function legacyFieldsForRow(raw) {
  const row = {
    id: Number(raw.id),
    ts: new Date(raw.ts).toISOString(),
    actor: raw.actor,
    event_type: raw.event_type,
    mandate_id: raw.mandate_id ?? null,
    proposal_id: raw.proposal_id ?? null,
    payload: canonical(payloadValueFromRow(raw.payload)),
    prev_hash: raw.prev_hash,
  };
  return raw.owner_id === null || raw.owner_id === undefined ? row : { ...row, owner_id: raw.owner_id };
}

function v2FieldsForRow(raw) {
  return {
    id: Number(raw.id),
    chain_id: raw.chain_id,
    chain_seq: Number(raw.chain_seq),
    chain_version: 2,
    ts: new Date(raw.ts).toISOString(),
    actor: raw.actor,
    event_type: raw.event_type,
    owner_id: raw.owner_id ?? null,
    mandate_id: raw.mandate_id ?? null,
    proposal_id: raw.proposal_id ?? null,
    payload: canonical(payloadValueFromRow(raw.payload)),
    prev_hash: raw.prev_hash,
  };
}

export function createAudit(database = defaultDb) {
  const append = async (event, transactionClient) => {
    const persist = async (tx) => {
      const sessionOwner = currentUserId();
      const eventOwner = event.owner_id?.toLowerCase();
      if (sessionOwner && eventOwner && sessionOwner.toLowerCase() !== eventOwner) {
        throw new Error('Audit owner does not match the authenticated user.');
      }
      const owner_id = sessionOwner?.toLowerCase() ?? eventOwner ?? null;
      const registryChange = event.event_type === 'REGISTRY_CHANGE';
      if (registryChange && owner_id !== null) throw new Error('Registry audit events cannot have a user owner.');
      const chain_id = registryChange ? 'system' : chainIdForOwner(owner_id);
      // Lock only this chain partition so independent users append concurrently.
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`audit-chain:${chain_id}`]);
      const latest = await tx.query(
        'SELECT chain_seq, hash FROM audit_events WHERE chain_version=2 AND chain_id=$1 ORDER BY chain_seq DESC LIMIT 1',
        [chain_id],
      );
      const sequence = await tx.query("SELECT nextval(pg_get_serial_sequence('audit_events','id')) AS id");
      const id = Number(sequence.rows[0].id);
      const chain_seq = latest.rowCount ? Number(latest.rows[0].chain_seq) + 1 : 1;
      const prev_hash = latest.rows[0]?.hash?.trim() ?? '';
      const payloadValue = event.payload ?? null;
      const ts = event.ts ?? new Date().toISOString();
      const fields = {
        id,
        chain_id,
        chain_seq,
        chain_version: 2,
        ts,
        actor: event.actor,
        event_type: event.event_type,
        owner_id,
        mandate_id: event.mandate_id ?? null,
        proposal_id: event.proposal_id ?? null,
        payload: canonical(payloadValue),
        prev_hash,
      };
      const hash = digest(prev_hash, fields);
      const result = await tx.query(
        `INSERT INTO audit_events(
           id, ts, actor, event_type, owner_id, mandate_id, proposal_id,
           payload, prev_hash, hash, chain_id, chain_seq, chain_version
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,2) RETURNING ts`,
        [
          id, fields.ts, fields.actor, fields.event_type, owner_id,
          fields.mandate_id, fields.proposal_id, JSON.stringify(payloadValue),
          prev_hash, hash, chain_id, chain_seq,
        ],
      );
      return {
        ...fields,
        ts: new Date(result.rows[0].ts).toISOString(),
        payload: payloadValue,
        hash,
      };
    };
    return transactionClient ? persist(transactionClient) : database.transaction(persist);
  };

  const list = async ({ proposal_id, mandate_id } = {}) => {
    const filters = [];
    const values = [];
    const ownerId = currentUserId();
    if (ownerId) { values.push(ownerId); filters.push(`owner_id=$${values.length}`); }
    if (proposal_id !== undefined) { values.push(proposal_id); filters.push(`proposal_id=$${values.length}`); }
    if (mandate_id !== undefined) { values.push(mandate_id); filters.push(`mandate_id=$${values.length}`); }
    const result = await database.query(
      `SELECT * FROM audit_events${filters.length ? ` WHERE ${filters.join(' AND ')}` : ''} ORDER BY id`,
      values,
    );
    return result.rows.map((row) => ({
      ...row,
      id: Number(row.id),
      chain_seq: row.chain_seq !== null && row.chain_seq !== undefined ? Number(row.chain_seq) : null,
      chain_version: Number(row.chain_version ?? 1),
      ts: new Date(row.ts).toISOString(),
      hash: row.hash.trim(),
      payload: payloadValueFromRow(row.payload),
    }));
  };

  const verifyLegacyChain = async () => {
    const result = await database.query('SELECT * FROM audit_events WHERE chain_version=1 ORDER BY id');
    let previous = '';
    for (const raw of result.rows) {
      const id = Number.isFinite(Number(raw?.id)) ? Number(raw.id) : null;
      let hash;
      let computed;
      try {
        if (typeof raw?.hash !== 'string' || typeof raw?.prev_hash !== 'string') {
          return { ok: false, broken_at: id, chain_id: 'legacy', reason: 'MALFORMED_RECORD' };
        }
        hash = raw.hash.trim();
        const hashed = legacyFieldsForRow(raw);
        computed = digest(previous, hashed);
      } catch {
        return { ok: false, broken_at: id, chain_id: 'legacy', reason: 'MALFORMED_RECORD' };
      }
      if (raw.prev_hash !== previous || computed !== hash) {
        return { ok: false, broken_at: id, chain_id: 'legacy', reason: 'HASH_OR_LINK_MISMATCH' };
      }
      previous = hash;
    }
    return { ok: true, broken_at: null, count: result.rowCount };
  };

  const verifyPartitionedChains = async (chainId) => {
    const params = [];
    let where = 'WHERE chain_version=2';
    if (chainId) {
      params.push(chainId);
      where += ` AND chain_id=$${params.length}`;
    }
    const result = await database.query(
      `SELECT * FROM audit_events ${where} ORDER BY chain_id, chain_seq, id`,
      params,
    );
    const byChain = new Map();
    for (const raw of result.rows) {
      const key = raw.chain_id ?? '__missing__';
      if (!byChain.has(key)) byChain.set(key, []);
      byChain.get(key).push(raw);
    }
    const chains = {};
    for (const [key, rows] of byChain.entries()) {
      let expectedSeq = 1;
      let previous = '';
      for (const raw of rows) {
        const id = Number.isFinite(Number(raw?.id)) ? Number(raw.id) : null;
        const seq = Number(raw?.chain_seq);
        if (!raw?.chain_id || !Number.isSafeInteger(seq) || seq !== expectedSeq) {
          return { ok: false, broken_at: id, chain_id: key, reason: 'SEQUENCE_GAP_OR_REORDER' };
        }
        let hash;
        let computed;
        try {
          if (typeof raw?.hash !== 'string' || typeof raw?.prev_hash !== 'string') {
            return { ok: false, broken_at: id, chain_id: key, reason: 'MALFORMED_RECORD' };
          }
          hash = raw.hash.trim();
          const hashed = v2FieldsForRow(raw);
          computed = digest(previous, hashed);
        } catch {
          return { ok: false, broken_at: id, chain_id: key, reason: 'MALFORMED_RECORD' };
        }
        if (raw.prev_hash !== previous || computed !== hash) {
          return { ok: false, broken_at: id, chain_id: key, reason: 'HASH_OR_LINK_MISMATCH' };
        }
        previous = hash;
        expectedSeq += 1;
      }
      chains[key] = { ok: true, length: rows.length, head_hash: previous };
    }
    return { ok: true, broken_at: null, chains };
  };

  const verifyChain = async ({ chain_id } = {}) => {
    if (chain_id) {
      return verifyPartitionedChains(chain_id);
    }
    const legacy = await verifyLegacyChain();
    if (!legacy.ok) return legacy;
    const partitioned = await verifyPartitionedChains();
    if (!partitioned.ok) return partitioned;
    return {
      ok: true,
      broken_at: null,
      legacy_count: legacy.count,
      chains: partitioned.chains,
    };
  };

  return Object.freeze({ append, list, verifyChain, chainIdForOwner });
}

const audit = createAudit();
export const append = audit.append;
export const list = audit.list;
export const verifyChain = audit.verifyChain;
export { canonical as canonicalizeAudit };
