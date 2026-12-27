// Deterministic canonical purchase-approval snapshots with SHA-256 digest and HMAC-SHA256 authentication.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const SNAPSHOT_SCHEMA_VERSION = 1;
export const MIN_HMAC_SECRET_LENGTH = 32;

export class ApprovalConfigError extends Error {
  constructor(message = 'Purchase approval signing configuration is missing or invalid.') {
    super(message);
    this.name = 'ApprovalConfigError';
    this.code = 'APPROVAL_SIGNING_NOT_CONFIGURED';
    this.status = 503;
  }
}

export function canonicalize(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite numbers cannot be canonically serialized.');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => (entry === undefined ? 'null' : canonicalize(entry))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`Unsupported value type in canonical serialization: ${typeof value}`);
}

export function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function safeEqualHex(actualHex, expectedHex) {
  if (typeof actualHex !== 'string' || typeof expectedHex !== 'string') return false;
  const actual = actualHex.trim().toLowerCase();
  const expected = expectedHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(actual) || !/^[a-f0-9]{64}$/.test(expected)) return false;
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function getApprovalKeyConfig(env = process.env) {
  const activeSecret = env?.APPROVAL_HMAC_SECRET;
  const activeKeyId = (env?.APPROVAL_HMAC_KEY_ID ?? 'v1').trim();
  if (typeof activeSecret !== 'string' || activeSecret.length < MIN_HMAC_SECRET_LENGTH) {
    throw new ApprovalConfigError('APPROVAL_HMAC_SECRET must be set to at least 32 characters.');
  }
  if (!activeKeyId || activeKeyId.length > 64) {
    throw new ApprovalConfigError('APPROVAL_HMAC_KEY_ID must be a non-empty string up to 64 characters.');
  }
  const keys = new Map([[activeKeyId, activeSecret]]);
  if (env?.APPROVAL_HMAC_PREVIOUS_SECRETS && String(env.APPROVAL_HMAC_PREVIOUS_SECRETS).trim()) {
    let parsed;
    try {
      parsed = JSON.parse(String(env.APPROVAL_HMAC_PREVIOUS_SECRETS));
    } catch {
      throw new ApprovalConfigError('APPROVAL_HMAC_PREVIOUS_SECRETS must be valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ApprovalConfigError('APPROVAL_HMAC_PREVIOUS_SECRETS must be a JSON object mapping key IDs to secrets.');
    }
    for (const [keyId, secret] of Object.entries(parsed)) {
      if (!keyId || keyId.length > 64 || typeof secret !== 'string' || secret.length < MIN_HMAC_SECRET_LENGTH) {
        throw new ApprovalConfigError('Each entry in APPROVAL_HMAC_PREVIOUS_SECRETS must have a valid key ID and a secret of at least 32 characters.');
      }
      if (!keys.has(keyId)) keys.set(keyId, secret);
    }
  }
  return { activeKeyId, activeSecret, keys };
}

function compactObject(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

// Lifecycle fields change after reservation. Bind the purchase independently of them.
export function purchaseTerms(proposal, payee) {
  const { items, currency, total_cents, merchant_id, mandate_id, mandate_version, checkout_mode,
    payment_mode, simulated, sandbox_only, shipping_cents, tax_cents, payable_charges_known,
    payable_total_cents, payment_observation, evidence } = proposal;
  return sha256Hex(canonicalize(compactObject({ items, currency, total_cents, merchant_id, mandate_id,
    mandate_version, checkout_mode, payment_mode, simulated, sandbox_only, shipping_cents, tax_cents,
    payable_charges_known, payable_total_cents, payment_observation, evidence, payee })));
}

export function buildApprovalSnapshot({
  payee,
  approvalId,
  userId,
  mandate,
  proposal,
  evaluation = null,
  policyDecision,
  approvedAt,
  expiresAt,
}) {
  if (!approvalId || !userId || !mandate || !proposal || !policyDecision || !approvedAt || !expiresAt) {
    throw new TypeError('Missing required fields to build an approval snapshot.');
  }
  const observation = proposal.payment_observation ?? evaluation?.observation ?? null;
  const listing = proposal.sandbox_listing ?? null;
  const rawItems = Array.isArray(proposal.items) ? proposal.items : [];
  const items = rawItems.map((item) => compactObject({
    sku: String(item.sku),
    name: item.name !== undefined ? String(item.name) : undefined,
    quantity: Number(item.quantity),
    unit_price_cents: Number(item.unit_price_cents),
    variant: item.variant !== undefined && item.variant !== null ? item.variant : undefined,
  }));
  const quantity = items.reduce((sum, item) => sum + item.quantity, 0);
  const subtotal_cents = items.reduce((sum, item) => sum + item.quantity * item.unit_price_cents, 0);
  const singleItem = items.length === 1 ? items[0] : null;
  const product = compactObject({
    sku: singleItem?.sku ?? undefined,
    title: observation?.title ?? listing?.title ?? singleItem?.name ?? undefined,
    description: observation?.text ? String(observation.text).slice(0, 1000) : undefined,
    variant: singleItem?.variant ?? proposal.variant ?? undefined,
    merchant_id: proposal.merchant_id ?? undefined,
    merchant_name: listing?.merchant_name ?? observation?.seller ?? undefined,
    domain: observation?.domain ?? listing?.domain ?? undefined,
    offer_url: observation?.url ?? listing?.url ?? undefined,
    source: observation?.source ?? listing?.source ?? undefined,
    content_hash: observation?.content_hash ?? undefined,
  });

  const snapshot = compactObject({
    snapshot_schema_version: SNAPSHOT_SCHEMA_VERSION,
    terms_hash: purchaseTerms(proposal, payee),
    payable_total_cents: proposal.payable_charges_known === true ? proposal.payable_total_cents : undefined,
    approval_id: String(approvalId),
    user_id: String(userId),
    mandate_id: String(mandate.mandate_id),
    mandate_version: Number(mandate.version),
    proposal_id: String(proposal.proposal_id),
    proposal_version: Number(proposal.version ?? 1),
    purchase_evidence_hash: proposal.evidence?.purchase_evidence
      ? sha256Hex(canonicalize(proposal.evidence.purchase_evidence)) : undefined,
    evaluation_id: evaluation?.evaluation_id ?? undefined,
    product,
    items,
    quantity,
    unit_price_cents: singleItem ? singleItem.unit_price_cents : undefined,
    currency: String(proposal.currency),
    subtotal_cents,
    shipping_cents: Number.isSafeInteger(proposal.shipping_cents) ? proposal.shipping_cents : undefined,
    tax_cents: Number.isSafeInteger(proposal.tax_cents) ? proposal.tax_cents : undefined,
    total_cents: Number(proposal.total_cents),
    payment_mode: proposal.payment_mode ?? undefined,
    checkout_mode: proposal.checkout_mode ?? undefined,
    simulated: typeof proposal.simulated === 'boolean' ? proposal.simulated : undefined,
    policy_evaluation: {
      decision: String(policyDecision.decision),
      reasons: Array.isArray(policyDecision.reasons) ? policyDecision.reasons : [],
      checks: Array.isArray(policyDecision.checks) ? policyDecision.checks : [],
      evaluated_at: proposal.evidence?.evaluated_at ?? approvedAt,
    },
    approved_at: new Date(approvedAt).toISOString(),
    expires_at: new Date(expiresAt).toISOString(),
  });
  return snapshot;
}

function computeHmac(secret, keyId, snapshotSha256, canonicalJson) {
  return createHmac('sha256', secret)
    .update(`${keyId}:${snapshotSha256}:${canonicalJson}`, 'utf8')
    .digest('hex');
}

export function signSnapshot(snapshot, env = process.env) {
  const { activeKeyId, activeSecret } = getApprovalKeyConfig(env);
  const canonicalJson = canonicalize(snapshot);
  const snapshot_sha256 = sha256Hex(canonicalJson);
  const snapshot_hmac = computeHmac(activeSecret, activeKeyId, snapshot_sha256, canonicalJson);
  return { canonicalJson, snapshot_sha256, snapshot_hmac, hmac_key_id: activeKeyId };
}

export function verifySnapshotIntegrity(record, env = process.env) {
  let keyConfig;
  try {
    keyConfig = getApprovalKeyConfig(env);
  } catch (error) {
    return { ok: false, reason: 'SIGNING_NOT_CONFIGURED', message: error.message };
  }
  if (!record || !record.snapshot || typeof record.snapshot !== 'object') {
    return { ok: false, reason: 'SNAPSHOT_MISSING', message: 'Approval snapshot is missing.' };
  }
  const keyId = typeof record.hmac_key_id === 'string' ? record.hmac_key_id.trim() : '';
  if (!keyId || !keyConfig.keys.has(keyId)) {
    return { ok: false, reason: 'UNKNOWN_KEY_ID', message: 'Approval snapshot signing key is not recognized.' };
  }
  let canonicalJson;
  try {
    canonicalJson = canonicalize(record.snapshot);
  } catch {
    return { ok: false, reason: 'SNAPSHOT_INVALID', message: 'Approval snapshot cannot be serialized canonically.' };
  }
  const computedSha256 = sha256Hex(canonicalJson);
  if (!safeEqualHex(record.snapshot_sha256, computedSha256)) {
    return { ok: false, reason: 'SHA256_MISMATCH', message: 'Approval snapshot digest does not match.' };
  }
  const secret = keyConfig.keys.get(keyId);
  const computedHmac = computeHmac(secret, keyId, computedSha256, canonicalJson);
  if (!safeEqualHex(record.snapshot_hmac, computedHmac)) {
    return { ok: false, reason: 'HMAC_MISMATCH', message: 'Approval snapshot signature verification failed.' };
  }
  return { ok: true, reason: null };
}

export function fingerprintCheckoutRequest({ proposalId, approvalId, userId, items, totalCents, currency, termsHash }) {
  return sha256Hex(canonicalize({
    terms_hash: termsHash,
    approval_id: approvalId ?? null,
    currency: currency ?? null,
    items: items ?? null,
    proposal_id: String(proposalId),
    total_cents: totalCents ?? null,
    user_id: String(userId),
  }));
}
