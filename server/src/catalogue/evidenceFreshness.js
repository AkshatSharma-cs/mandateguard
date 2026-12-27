const AGE_LIMITS_MS = Object.freeze({
  website: 30 * 24 * 60 * 60 * 1000,
  seller: 7 * 24 * 60 * 60 * 1000,
  listing: 15 * 60 * 1000,
});
const ALLOWED_STATUSES = new Set([
  'observed', 'normalized', 'inferred', 'unknown', 'invalid', 'stale', 'source_mismatch', 'conflicting',
]);

const MATERIAL_FIELD = /price|currency|category|specification|seller|merchant|website|site|domain|listing|snapshot|(?:^|_)url(?:_|$)/i;
const WEBSITE_FIELD = /website|site|domain/i;
const SELLER_FIELD = /seller|merchant/i;
const LISTING_FIELD = /price|currency|category|specification|listing|snapshot|(?:^|_)url(?:_|$)/i;

function utcMillis(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!match) return null;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return null;
  const fraction = (match[3] ?? '').slice(0, 3).padEnd(3, '0');
  const canonical = new Date(millis).toISOString();
  if (canonical !== `${match[1]}T${match[2]}.${fraction}Z`) return null;
  return millis;
}

function evidenceTier(name) {
  if (WEBSITE_FIELD.test(name)) return 'website';
  if (SELLER_FIELD.test(name)) return 'seller';
  if (LISTING_FIELD.test(name)) return 'listing';
  return null;
}

function isPresent(value) {
  return value !== null && value !== undefined
    && !(typeof value === 'string' && value.trim() === '');
}

function host(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function mismatchedSource(field, sourceRecord) {
  if (field.source && sourceRecord.source
    && String(field.source).trim().toLowerCase() !== String(sourceRecord.source).trim().toLowerCase()) return true;

  const sourceUrl = field.source_url;
  const expectedUrl = sourceRecord.source_url ?? sourceRecord.website_url ?? sourceRecord.url;
  if (sourceUrl && expectedUrl) {
    const actualHost = host(sourceUrl);
    const expectedHost = host(expectedUrl);
    if (!actualHost || !expectedHost || actualHost !== expectedHost) return true;
  }

  const expectedDomain = sourceRecord.domain;
  if (expectedDomain && sourceUrl) {
    const actualHost = host(sourceUrl);
    const domain = String(expectedDomain).trim().toLowerCase().replace(/^www\./, '');
    if (!actualHost || (actualHost !== domain && !actualHost.endsWith(`.${domain}`))) return true;
  }
  return false;
}

function tierRecord(sourceRecord, tier) {
  const record = sourceRecord[`${tier}_evidence`] ?? sourceRecord[`${tier}_record`] ?? sourceRecord[tier];
  return record && typeof record === 'object' && !Array.isArray(record) ? record : {};
}

function timestampFor(field, tier, name, sourceRecord) {
  const record = tierRecord(sourceRecord, tier);
  const isSnapshot = /snapshot/i.test(name);
  if (tier === 'listing' && isSnapshot) {
    return field.observed_at ?? field.observed_at_utc
      ?? sourceRecord.listing_snapshot_observed_at_utc
      ?? sourceRecord.snapshot_observed_at_utc
      ?? record.listing_snapshot_observed_at_utc
      ?? record.snapshot_observed_at_utc
      ?? null;
  }
  if (tier === 'listing') {
    return field.observed_at ?? field.observed_at_utc
      ?? sourceRecord.listing_observed_at_utc
      ?? record.listing_observed_at_utc
      ?? null;
  }
  const specificVerifiedAt = tier === 'website' ? sourceRecord.website_verified_at_utc : sourceRecord.seller_verified_at_utc;
  return field.observed_at ?? field.observed_at_utc
    ?? sourceRecord[`${tier}_observed_at_utc`]
    ?? specificVerifiedAt
    ?? sourceRecord.verified_at_utc
    ?? record.verified_at_utc
    ?? record.observed_at_utc
    ?? null;
}

function expiryFor(field, tier, sourceRecord) {
  const record = tierRecord(sourceRecord, tier);
  const expiry = field.expires_at_utc ?? sourceRecord[`${tier}_expires_at_utc`]
    ?? record.expires_at_utc ?? sourceRecord.expires_at_utc;
  return expiry == null ? undefined : utcMillis(expiry);
}

function addReason(reasons, code) {
  if (!reasons.includes(code)) reasons.push(code);
}

/**
 * Deterministically checks material product evidence.
 *
 * Input contract:
 *   { fields, sourceRecord, decisionAt, refreshResult, sourceSnapshot }
 * A usable refreshResult is { status: 'success', fields, sourceRecord? }. Its
 * fields replace the original map for the decision; a success flag alone is
 * insufficient. A server-resolved source snapshot can be used with its
 * original timestamps when no refresh was attempted. An explicit refresh
 * failure takes precedence. This function performs no network requests.
 */
export function evaluateEvidenceFreshness({
  fields = {},
  sourceRecord = {},
  decisionAt,
  refreshResult = null,
  sourceSnapshot = null,
} = {}) {
  const reasons = [];
  sourceRecord = sourceRecord && typeof sourceRecord === 'object' && !Array.isArray(sourceRecord) ? sourceRecord : {};
  const decisionMillis = utcMillis(decisionAt);
  if (decisionMillis === null) addReason(reasons, 'INVALID_DECISION_TIMESTAMP');

  const refreshSucceeded = refreshResult?.status === 'success'
    && refreshResult.fields && typeof refreshResult.fields === 'object'
    && !Array.isArray(refreshResult.fields);
  const snapshotUsable = refreshResult === null && sourceSnapshot?.fields
    && typeof sourceSnapshot.fields === 'object' && !Array.isArray(sourceSnapshot.fields);
  if (!refreshSucceeded && !snapshotUsable) addReason(reasons, 'REFRESH_UNAVAILABLE');

  const evidenceFields = refreshSucceeded ? refreshResult.fields : snapshotUsable ? sourceSnapshot.fields : fields;
  const effectiveSource = refreshSucceeded && refreshResult.sourceRecord
    ? (typeof refreshResult.sourceRecord === 'object' && !Array.isArray(refreshResult.sourceRecord)
      ? refreshResult.sourceRecord : {}) : sourceRecord;
  const outputFields = {};
  const safeFields = evidenceFields && typeof evidenceFields === 'object' && !Array.isArray(evidenceFields)
    ? evidenceFields : {};
  const materialNames = Object.keys(safeFields).filter((name) => MATERIAL_FIELD.test(name));

  if (!materialNames.length) addReason(reasons, 'NO_MATERIAL_EVIDENCE');

  for (const name of Object.keys(safeFields)) {
    const inputField = safeFields[name];
    if (!inputField || typeof inputField !== 'object' || Array.isArray(inputField)) {
      outputFields[name] = { value: inputField ?? null, status: 'invalid' };
      if (MATERIAL_FIELD.test(name)) addReason(reasons, 'INVALID_EVIDENCE');
      continue;
    }

    const field = { ...inputField };
    outputFields[name] = field;
    const tier = evidenceTier(name);
    if (!tier) continue;

    if (!isPresent(field.value)) {
      addReason(reasons, field.status === 'invalid' ? 'INVALID_EVIDENCE' : 'MISSING_EVIDENCE');
    }
    if (!ALLOWED_STATUSES.has(field.status)) addReason(reasons, 'INVALID_EVIDENCE');
    if (field.status === 'conflicting') addReason(reasons, 'CONFLICTING_EVIDENCE');
    else if (field.status === 'source_mismatch') addReason(reasons, 'SOURCE_MISMATCH');
    else if (field.status === 'stale') addReason(reasons, 'STALE_EVIDENCE');
    else if (field.status === 'unknown') addReason(reasons, 'UNKNOWN_EVIDENCE');
    else if (field.status === 'invalid') addReason(reasons, 'INVALID_EVIDENCE');
    else if (field.status === 'inferred') addReason(reasons, 'INFERRED_EVIDENCE');

    if (!field.source && !field.source_url) addReason(reasons, 'MISSING_SOURCE_ATTRIBUTION');
    if (mismatchedSource(field, effectiveSource)) {
      if (field.status !== 'source_mismatch') field.lineage_status = field.status;
      field.status = 'source_mismatch';
      addReason(reasons, 'SOURCE_MISMATCH');
      continue;
    }

    const observedAt = utcMillis(timestampFor(field, tier, name, effectiveSource));
    if (observedAt === null) {
      addReason(reasons, 'MISSING_OR_INVALID_TIMESTAMP');
      continue;
    }
    if (decisionMillis !== null && observedAt > decisionMillis) {
      addReason(reasons, 'FUTURE_TIMESTAMP');
      continue;
    }

    const expiry = expiryFor(field, tier, effectiveSource);
    if (expiry === null) {
      addReason(reasons, 'MISSING_OR_INVALID_TIMESTAMP');
      continue;
    }
    if (expiry !== undefined && (expiry <= decisionMillis || expiry < observedAt)) {
      if (field.status !== 'stale') field.lineage_status = field.status;
      field.status = 'stale';
      addReason(reasons, 'EXPIRED_EVIDENCE');
    } else if (decisionMillis !== null && decisionMillis - observedAt >= AGE_LIMITS_MS[tier]) {
      if (field.status !== 'stale') field.lineage_status = field.status;
      field.status = 'stale';
      addReason(reasons, 'STALE_EVIDENCE');
    }
  }

  const freshnessStatus = reasons.length === 0 ? 'fresh' : reasons.includes('STALE_EVIDENCE')
    ? 'stale' : 'blocked';
  return {
    fields: outputFields,
    freshness_status: freshnessStatus,
    reason_codes: reasons,
    refreshed: refreshSucceeded,
  };
}

/**
 * Pre-approval readiness only. This does not initiate refresh or perform
 * approval-snapshot, checkout, or capture revalidation.
 */
export function checkPreApprovalEvidence(input) {
  const evidence = evaluateEvidenceFreshness(input);
  const blockingReasons = new Set([
    'INVALID_DECISION_TIMESTAMP', 'REFRESH_UNAVAILABLE', 'NO_MATERIAL_EVIDENCE',
    'INVALID_EVIDENCE', 'MISSING_EVIDENCE', 'UNKNOWN_EVIDENCE', 'INFERRED_EVIDENCE',
    'CONFLICTING_EVIDENCE', 'SOURCE_MISMATCH', 'MISSING_SOURCE_ATTRIBUTION', 'MISSING_OR_INVALID_TIMESTAMP',
    'EXPIRED_EVIDENCE',
    'FUTURE_TIMESTAMP', 'STALE_EVIDENCE',
  ]);
  const blocked = evidence.reason_codes.some((code) => blockingReasons.has(code));
  return {
    decision: blocked ? 'BLOCK' : 'READY',
    reason_codes: evidence.reason_codes,
    evidence,
  };
}
