import { resolveOffer as platformResolve, handoffOnly } from '../policy/registry.js';
// Purchase approval lifecycle, purchase-condition revalidation, single-use atomic consumption, and checkout idempotency.
import { randomUUID } from 'node:crypto';
import { db as defaultDb, getMandate, getProposal, getEvaluation, listCapturedSkus, saveProposal } from '../db.js';
import { append as defaultAppend } from '../audit.js';
import { buildCatalogueMap } from '../catalogue/index.js';
import { evaluate as defaultEvaluate, evaluatePurchase } from '../policy/engine.js';
import { fingerprint } from '../payments/evidence.js';
import {
  buildApprovalSnapshot, purchaseTerms,
  fingerprintCheckoutRequest,
  signSnapshot,
  verifySnapshotIntegrity,
  canonicalize, sha256Hex,
} from './snapshot.js';

export class ApprovalError extends Error {
  constructor(code, message, status = 409, details = undefined) {
    super(message);
    this.name = 'ApprovalError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

const parseJson = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;

export function publicApprovalView(row, now = new Date()) {
  if (!row) return null;
  const snapshot = parseJson(row.snapshot);
  const expiresAtMs = new Date(row.expires_at).getTime();
  const rawStatus = row.state_status ?? row.status ?? 'ACTIVE';
  const effectiveStatus = rawStatus === 'ACTIVE' && (!Number.isFinite(expiresAtMs) || expiresAtMs <= now.getTime())
    ? 'EXPIRED'
    : rawStatus;
  return {
    approval_id: row.approval_id,
    proposal_id: row.proposal_id,
    proposal_version: Number(row.proposal_version ?? 1),
    mandate_id: row.mandate_id ?? snapshot?.mandate_id ?? null,
    mandate_version: Number(row.mandate_version),
    evaluation_id: row.evaluation_id ?? null,
    status: effectiveStatus,
    snapshot,
    snapshot_sha256: String(row.snapshot_sha256 ?? '').trim(),
    hmac_key_id: row.hmac_key_id ?? null,
    approved_at: row.approved_at ? new Date(row.approved_at).toISOString() : null,
    expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    consumed_at: row.consumed_at ? new Date(row.consumed_at).toISOString() : null,
    revoked_at: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    revocation_reason: row.revocation_reason ?? null,
  };
}

export async function evaluateProposalConditions({
  proposal,
  mandate,
  now = new Date(),
  catalogueProducts = buildCatalogueMap,
  resolveOffer = platformResolve,
  policy = defaultEvaluate,
  storage = { listCapturedSkus: (id, tx) => listCapturedSkus(id, tx) },
  executor = defaultDb,
}) {
  if (handoffOnly(proposal)) return { decision: 'BLOCK', checks: [],
    reasons: [{ code: 'EXTERNAL_HANDOFF_ONLY', severity: 'BLOCK', source: 'deterministic', message: 'External listing' }] };
  const allProducts = catalogueProducts();
  const involved = (proposal.items ?? []).map((item) => allProducts.get(item.sku)).filter(Boolean);
  if (!Array.isArray(proposal.items) || proposal.items.length === 0
    || involved.length !== proposal.items.length
    || proposal.evidence?.catalogue_hash !== fingerprint(involved)) {
    return {
      decision: 'BLOCK',
      reasons: [{ code: 'CATALOGUE_CHANGED', severity: 'BLOCK', source: 'deterministic',
        message: 'Stored catalogue evidence no longer matches current catalogue' }],
      checks: [],
    };
  }
  const extractions = proposal.evidence?.extractions ?? {};
  const flags = proposal.evidence?.sanitize_flags ?? {};
  const trustedCatalogue = new Map(allProducts);
  for (const product of involved) trustedCatalogue.set(product.product_id, product);
  const capturedSkus = await storage.listCapturedSkus(mandate.mandate_id, executor);
  return evaluatePurchase({
    resolveOffer, executor,
    mandate,
    proposal,
    catalogue: trustedCatalogue,
    extractions: new Map(Object.entries(extractions)),
    sanitizeFlags: new Map(Object.entries(flags)),
    captured: capturedSkus.map((sku) => ({ mandate_id: mandate.mandate_id, sku })),
    now,
  }, policy);
}

function itemsMatchSnapshot(proposalItems, snapshotItems) {
  if (!Array.isArray(proposalItems) || !Array.isArray(snapshotItems)) return false;
  if (proposalItems.length !== snapshotItems.length) return false;
  const normalize = (items) => items.map((item) => ({
    sku: String(item.sku),
    quantity: Number(item.quantity),
    unit_price_cents: Number(item.unit_price_cents),
    variant: item.variant ?? null,
  }));
  return canonicalize(normalize(proposalItems)) === canonicalize(normalize(snapshotItems));
}

export async function loadApprovalRow(approvalId, userId, executor = defaultDb, { forUpdate = false } = {}) {
  const lock = forUpdate ? ' FOR UPDATE OF st' : '';
  const result = await executor.query(
    `SELECT pa.approval_id, pa.proposal_id, pa.owner_id, pa.mandate_id, pa.mandate_version,
            pa.proposal_version, pa.evaluation_id, pa.snapshot, pa.snapshot_sha256,
            pa.snapshot_hmac, pa.hmac_key_id, pa.approved_at, pa.expires_at, pa.created_at,
            st.status AS state_status, st.consumed_at, st.consumed_by_key, st.revoked_at,
            st.revocation_reason, st.version AS state_version
     FROM purchase_approvals pa
     JOIN approval_states st ON st.approval_id = pa.approval_id AND st.owner_id = pa.owner_id
     WHERE pa.approval_id = $1 AND pa.owner_id = $2${lock}`,
    [approvalId, userId],
  );
  return result.rows[0] ?? null;
}

export async function listApprovalsForProposal(proposalId, userId, { database = defaultDb, clock = () => new Date() } = {}) {
  const result = await database.query(
    `SELECT pa.approval_id, pa.proposal_id, pa.owner_id, pa.mandate_id, pa.mandate_version,
            pa.proposal_version, pa.evaluation_id, pa.snapshot, pa.snapshot_sha256,
            pa.snapshot_hmac, pa.hmac_key_id, pa.approved_at, pa.expires_at, pa.created_at,
            st.status AS state_status, st.consumed_at, st.consumed_by_key, st.revoked_at,
            st.revocation_reason, st.version AS state_version
     FROM purchase_approvals pa
     JOIN approval_states st ON st.approval_id = pa.approval_id AND st.owner_id = pa.owner_id
     WHERE pa.proposal_id = $1 AND pa.owner_id = $2
     ORDER BY pa.created_at DESC`,
    [proposalId, userId],
  );
  const now = clock();
  return result.rows.map((row) => publicApprovalView(row, now));
}

export function createApprovalService({
  database = defaultDb,
  append = defaultAppend,
  policy = defaultEvaluate,
  catalogueProducts = buildCatalogueMap,
  resolveOffer = platformResolve,
  clock = () => new Date(),
  env = process.env,
  ttlMs = DEFAULT_APPROVAL_TTL_MS,
  getMandateFn = (id, tx, ownerId) => getMandate(id, tx, ownerId),
  getProposalFn = (id, tx, ownerId) => getProposal(id, tx, ownerId),
  getEvaluationFn = (id, tx, ownerId) => getEvaluation(id, tx, ownerId),
  listCapturedSkusFn = (id, tx, ownerId) => listCapturedSkus(id, tx, ownerId),
  saveProposalFn = (p, tx) => saveProposal(p, tx),
} = {}) {
  async function createApproval({ proposalId, userId, ttlOverrideMs } = {}) {
    if (!userId) throw new ApprovalError('AUTH_REQUIRED', 'Sign in to approve a purchase.', 401);
    const now = clock();
    const effectiveTtlMs = Number.isSafeInteger(ttlOverrideMs) && ttlOverrideMs > 0
      ? Math.min(ttlOverrideMs, 24 * 60 * 60_000)
      : ttlMs;
    const approvedAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + effectiveTtlMs).toISOString();
    const approvalId = randomUUID();

    const row = await database.transaction(async (tx) => {
      const proposal = await getProposalFn(proposalId, tx, userId);
      if (!proposal) throw new ApprovalError('NOT_FOUND', 'Proposal not found.', 404);
      if (proposal.source !== 'protected' || proposal.status !== 'ALLOWED') {
        throw new ApprovalError('PROPOSAL_NOT_APPROVABLE', 'Only an allowed protected proposal can be approved.', 409);
      }
      const mandate = await getMandateFn(proposal.mandate_id, tx, userId);
      if (!mandate) throw new ApprovalError('MANDATE_NOT_FOUND', 'Mandate not found.', 409);
      const mandateExpiry = Date.parse(mandate.expires_at);
      if (mandate.status !== 'active' || !(mandateExpiry > now.getTime())) {
        throw new ApprovalError('MANDATE_INACTIVE', 'The referenced mandate is not active.', 409);
      }
      if (Number(mandate.version) !== Number(proposal.mandate_version)) {
        throw new ApprovalError('MANDATE_VERSION_CHANGED', 'The mandate changed after this proposal was generated. Re-run evaluation before approving.', 409);
      }
      if (handoffOnly(proposal)) throw new ApprovalError('EXTERNAL_HANDOFF_ONLY', 'External listings cannot be approved for payment.', 409);
      const evaluation = await getEvaluationFn(proposal.proposal_id, tx, userId);
      const policyDecision = await evaluateProposalConditions({
        proposal,
        mandate,
        now,
        catalogueProducts, resolveOffer,
        policy,
        storage: { listCapturedSkus: (mId, exec) => listCapturedSkusFn(mId, exec, userId) },
        executor: tx,
      });
      if (policyDecision.decision !== 'ALLOW') {
        throw new ApprovalError('POLICY_REJECTED', 'Policy evaluation does not permit approval of this purchase.', 409, { decision: policyDecision });
      }

      const snapshot = buildApprovalSnapshot({
        payee: env.PAYPAL_BUSINESS_EMAIL,
        approvalId,
        userId,
        mandate,
        proposal,
        evaluation,
        policyDecision,
        approvedAt,
        expiresAt,
      });
      // Fails closed if APPROVAL_HMAC_SECRET is missing or invalid.
      const { snapshot_sha256, snapshot_hmac, hmac_key_id } = signSnapshot(snapshot, env);

      await tx.query(
        `INSERT INTO purchase_approvals(
           approval_id, proposal_id, owner_id, mandate_id, mandate_version, proposal_version,
           evaluation_id, snapshot, snapshot_sha256, snapshot_hmac, hmac_key_id,
           status, idempotency_key, version, created_at, approved_at, expires_at
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,'APPROVED',$12,1,$13,$13,$14)`,
        [
          approvalId, proposal.proposal_id, userId, mandate.mandate_id, Number(mandate.version),
          Number(proposal.version ?? 1), evaluation?.evaluation_id ?? null,
          JSON.stringify(snapshot), snapshot_sha256, snapshot_hmac, hmac_key_id,
          `approval:${approvalId}`, approvedAt, expiresAt,
        ],
      );
      await tx.query(
        `INSERT INTO approval_states(approval_id, owner_id, status, version, updated_at)
         VALUES($1,$2,'ACTIVE',1,$3)`,
        [approvalId, userId, approvedAt],
      );
      await append({
        actor: 'user',
        event_type: 'APPROVAL_SNAPSHOT_CREATED',
        owner_id: userId,
        mandate_id: mandate.mandate_id,
        proposal_id: proposal.proposal_id,
        payload: {
          approval_id: approvalId,
          mandate_version: Number(mandate.version),
          proposal_version: Number(proposal.version ?? 1),
          total_cents: snapshot.total_cents,
          currency: snapshot.currency,
          snapshot_sha256,
          hmac_key_id,
          expires_at: expiresAt,
        },
      }, tx);
      return loadApprovalRow(approvalId, userId, tx);
    });

    return publicApprovalView(row, now);
  }

  async function revalidateApproval({ approvalId, userId, proposalId, executor = database, allowedProposalStatuses = ['ALLOWED'], now = clock(), operation } = {}) {
    if (!userId) throw new ApprovalError('AUTH_REQUIRED', 'Sign in to continue.', 401);
    const row = await loadApprovalRow(approvalId, userId, executor);
    if (!row) {
      throw new ApprovalError('APPROVAL_NOT_FOUND', 'Purchase approval was not found.', 404);
    }
    const reject = async (code, message, status = 409, details = undefined) => {
      if (executor === database) await append({
        actor: 'system',
        event_type: 'APPROVAL_REJECTED',
        owner_id: userId,
        mandate_id: row.mandate_id ?? null,
        proposal_id: row.proposal_id ?? null,
        payload: { approval_id: approvalId, code, reason: message },
      }).catch(() => undefined);
      throw new ApprovalError(code, message, status, details);
    };

    // 1. User ownership verified by WHERE pa.owner_id = $2, double-check explicitly.
    if (row.owner_id !== userId) {
      await reject('APPROVAL_NOT_FOUND', 'Purchase approval was not found.', 404);
    }
    // 2. Expiration and lifecycle state check.
    const expected = operation === 'capture' ? 'CONSUMED' : operation === 'checkout' ? 'CONSUMING' : 'ACTIVE';
    if (row.state_status === 'CONSUMED' && expected !== 'CONSUMED') {
      await reject('APPROVAL_ALREADY_CONSUMED', 'This purchase approval has already been used.');
    }
    if (row.state_status === 'CONSUMING' && expected !== 'CONSUMING') {
      await reject('APPROVAL_IN_PROGRESS', 'A checkout is already in progress for this approval.');
    }
    if (row.state_status === 'REVOKED') {
      await reject('APPROVAL_REVOKED', 'This purchase approval was revoked.');
    }
    if (row.state_status === 'INVALIDATED') {
      await reject('APPROVAL_INVALIDATED', 'This purchase approval is no longer valid.');
    }
    if (row.state_status === 'EXPIRED' || new Date(row.expires_at).getTime() <= now.getTime()) {
      await reject('APPROVAL_EXPIRED', 'This purchase approval has expired. Please approve the purchase again.');
    }
    if (row.state_status !== expected || !(new Date(row.expires_at).getTime() > now.getTime())) {
      await reject('APPROVAL_STATE_CHANGED', 'The approval is no longer available for this operation.');
    }
    // 3. Snapshot SHA-256 and HMAC-SHA256 verification (fails closed).
    const snapshot = parseJson(row.snapshot);
    const integrity = verifySnapshotIntegrity({
      snapshot,
      snapshot_sha256: row.snapshot_sha256,
      snapshot_hmac: row.snapshot_hmac,
      hmac_key_id: row.hmac_key_id,
    }, env);
    if (!integrity.ok) {
      const code = integrity.reason === 'SIGNING_NOT_CONFIGURED' ? 'APPROVAL_SIGNING_NOT_CONFIGURED' : 'APPROVAL_INTEGRITY_INVALID';
      await reject(code, integrity.message, integrity.reason === 'SIGNING_NOT_CONFIGURED' ? 503 : 409);
    }
    if (snapshot.approval_id !== approvalId || snapshot.mandate_id !== row.mandate_id
      || Date.parse(snapshot.expires_at) !== new Date(row.expires_at).getTime()) {
      await reject('APPROVAL_INTEGRITY_INVALID', 'Approval identity or expiry changed.');
    }
    if (snapshot.user_id !== userId) {
      await reject('APPROVAL_OWNER_MISMATCH', 'Purchase approval does not belong to the authenticated user.', 403);
    }
    if (proposalId && (row.proposal_id !== proposalId || snapshot.proposal_id !== proposalId)) {
      await reject('APPROVAL_PROPOSAL_MISMATCH', 'Purchase approval does not match this proposal.');
    }
    // 4 & 5. Mandate exists, is active, unexpired, and version matches snapshot.
    const mandate = await getMandateFn(snapshot.mandate_id, executor, userId);
    if (!mandate) {
      await reject('MANDATE_NOT_FOUND', 'The mandate referenced by this approval no longer exists.');
    }
    const mandateExpiry = Date.parse(mandate.expires_at);
    if (mandate.status !== 'active' || !(mandateExpiry > now.getTime())) {
      await reject('MANDATE_INACTIVE', 'The mandate referenced by this approval is no longer active.');
    }
    if (Number(mandate.version) !== Number(snapshot.mandate_version)) {
      await reject('MANDATE_VERSION_CHANGED', 'The mandate has changed since you approved this purchase. Fresh approval is required.');
    }
    // 6. Proposal exists, matches user, version, and allowed status.
    const proposal = await getProposalFn(snapshot.proposal_id, executor, userId);
    if (!proposal) {
      await reject('PROPOSAL_NOT_FOUND', 'The approved proposal no longer exists.');
    }
    if (Number(proposal.version ?? 1) !== Number(snapshot.proposal_version)) {
      await reject('PROPOSAL_VERSION_CHANGED', 'The proposal has changed since approval. Fresh approval is required.');
    }
    if (proposal.source !== 'protected' || !allowedProposalStatuses.includes(proposal.status)) {
      await reject('PROPOSAL_NOT_CHECKOUTABLE', 'Proposal is not eligible for checkout.');
    }
    // 7. Product identity and merchant match snapshot.
    if (proposal.merchant_id !== snapshot.product?.merchant_id) {
      await reject('MERCHANT_MISMATCH', 'The merchant has changed since approval. Fresh approval is required.');
    }
    if (snapshot.product?.domain && proposal.payment_observation?.domain
      && proposal.payment_observation.domain !== snapshot.product.domain) {
      await reject('PRODUCT_MISMATCH', 'The merchant domain has changed since approval.');
    }
    if (snapshot.product?.offer_url && proposal.payment_observation?.url
      && proposal.payment_observation.url !== snapshot.product.offer_url) {
      await reject('PRODUCT_MISMATCH', 'The product offer URL has changed since approval.');
    }
    // 8. Price, currency, quantity, and total match snapshot.
    if (!itemsMatchSnapshot(proposal.items, snapshot.items)) {
      await reject('PRICE_OR_ITEMS_CHANGED', 'The approved items, quantities, or unit prices have changed. Fresh approval is required.');
    }
    if (proposal.currency !== snapshot.currency) {
      await reject('CURRENCY_MISMATCH', 'The currency has changed since approval. Fresh approval is required.');
    }
    if (Number(proposal.total_cents) !== Number(snapshot.total_cents)) {
      await reject('TOTAL_MISMATCH', 'The total price has changed since approval. Fresh approval is required.');
    }
    const totalQuantity = (proposal.items ?? []).reduce((sum, item) => sum + Number(item.quantity), 0);
    if (totalQuantity !== Number(snapshot.quantity)) {
      await reject('QUANTITY_MISMATCH', 'The quantity has changed since approval. Fresh approval is required.');
    }
    if (snapshot.purchase_evidence_hash !== undefined
      && snapshot.purchase_evidence_hash !== sha256Hex(canonicalize(proposal.evidence?.purchase_evidence ?? null))) {
      await reject('PRODUCT_MISMATCH', 'The approved listing evidence has changed.');
    }
    if (proposal.mandate_id !== snapshot.mandate_id || proposal.mandate_version !== snapshot.mandate_version
      || (snapshot.terms_hash && purchaseTerms(proposal, env.PAYPAL_BUSINESS_EMAIL) !== snapshot.terms_hash)) {
      await reject('PRODUCT_MISMATCH', 'Purchase details changed. Fresh approval is required.');
    }
    if (operation) {
      // The current order adapter sends only item totals. It cannot represent extra charges.
      if (!snapshot.terms_hash || !snapshot.purchase_evidence_hash || !env.PAYPAL_BUSINESS_EMAIL?.trim()
        || !Number.isSafeInteger(snapshot.payable_total_cents) || snapshot.payable_total_cents <= 0
        || proposal.payable_charges_known !== true || proposal.payable_total_cents !== snapshot.payable_total_cents
        || snapshot.payable_total_cents !== proposal.total_cents || proposal.total_cents !== snapshot.subtotal_cents
        || proposal.shipping_cents !== 0 || proposal.tax_cents !== 0
        || proposal.items.some(item => !item.variant?.trim?.() || catalogueProducts().get(item.sku)?.variant_id !== item.variant)) {
        await reject('PAYMENT_DETAILS_UNCONFIRMED', 'Confirmed payable amount, variant and merchant evidence are required.');
      }
    }
    // 9. Deterministic policy engine still permits purchase.
    const policyDecision = await evaluateProposalConditions({
      proposal,
      mandate,
      now,
      catalogueProducts, resolveOffer,
      policy,
      storage: { listCapturedSkus: (mId, exec) => listCapturedSkusFn(mId, exec, userId) },
      executor,
    });
    if (policyDecision.decision !== 'ALLOW') {
      await reject('POLICY_REJECTED', 'Deterministic policy re-evaluation rejected checkout.', 409, { decision: policyDecision });
    }
    return { approval: row, snapshot, mandate, proposal, policyDecision };
  }

  async function revokeApproval({ approvalId, userId, reason = 'USER_REVOKED' } = {}) {
    if (!userId) throw new ApprovalError('AUTH_REQUIRED', 'Sign in to continue.', 401);
    const now = clock().toISOString();
    return database.transaction(async (tx) => {
      const row = await loadApprovalRow(approvalId, userId, tx, { forUpdate: true });
      if (!row) throw new ApprovalError('APPROVAL_NOT_FOUND', 'Purchase approval was not found.', 404);
      if (row.state_status === 'CONSUMED') {
        throw new ApprovalError('APPROVAL_ALREADY_CONSUMED', 'A consumed approval cannot be revoked.');
      }
      if (row.state_status === 'CONSUMING') {
        throw new ApprovalError('APPROVAL_IN_PROGRESS', 'Cannot revoke an approval while checkout is in progress.');
      }
      if (row.state_status !== 'ACTIVE') {
        return publicApprovalView(row, new Date(now));
      }
      await tx.query(
        `UPDATE approval_states SET status='REVOKED', revoked_at=$1, revocation_reason=$2, version=version+1, updated_at=$1
         WHERE approval_id=$3 AND owner_id=$4 AND status='ACTIVE'`,
        [now, reason, approvalId, userId],
      );
      await append({
        actor: 'user',
        event_type: 'APPROVAL_REVOKED',
        owner_id: userId,
        mandate_id: row.mandate_id ?? null,
        proposal_id: row.proposal_id,
        payload: { approval_id: approvalId, reason },
      }, tx);
      return publicApprovalView(await loadApprovalRow(approvalId, userId, tx), new Date(now));
    });
  }

  async function reserveConsumptionAndIdempotency({
    approvalId,
    userId,
    proposalId,
    idempotencyKey,
    requestFingerprint,
  }) {
    const now = clock();
    const nowIso = now.toISOString();
    return database.transaction(async (tx) => {
      const locked = await tx.query("SELECT status FROM proposals WHERE proposal_id=$1 AND owner_id=$2 FOR UPDATE", [proposalId, userId]);
      if (!locked.rowCount) throw new ApprovalError('PROPOSAL_NOT_FOUND', 'Proposal unavailable.', 404);
      // Check existing idempotency key first (serialized per (owner_id, idempotency_key) via unique constraint).
      const existingIdemp = await tx.query(
        `SELECT * FROM checkout_idempotency WHERE owner_id=$1 AND idempotency_key=$2 FOR UPDATE`,
        [userId, idempotencyKey],
      );
      if (existingIdemp.rowCount) {
        const record = existingIdemp.rows[0];
        if (record.request_fingerprint.trim() !== requestFingerprint) {
          throw new ApprovalError('IDEMPOTENCY_KEY_REUSED', 'This idempotency key was already used with a different checkout request.', 409);
        }
        return { replayed: true, idempotency: record };
      }

      if (locked.rows[0].status !== 'ALLOWED' || (await tx.query(
        "SELECT 1 FROM checkout_idempotency WHERE owner_id=$1 AND proposal_id=$2 AND status <> 'FAILED'",
        [userId, proposalId])).rowCount) {
        throw new ApprovalError('CHECKOUT_IN_PROGRESS', 'This proposal already has a checkout.');
      }
      // Lock mutable approval state row for atomic single-use transition.
      const row = await loadApprovalRow(approvalId, userId, tx, { forUpdate: true });
      if (!row) throw new ApprovalError('APPROVAL_NOT_FOUND', 'Purchase approval was not found.', 404);
      if (row.proposal_id !== proposalId) {
        throw new ApprovalError('APPROVAL_PROPOSAL_MISMATCH', 'Purchase approval does not match this proposal.', 409);
      }
      if (row.state_status === 'CONSUMED') {
        throw new ApprovalError('APPROVAL_ALREADY_CONSUMED', 'This purchase approval has already been consumed.', 409);
      }
      if (row.state_status === 'CONSUMING') {
        throw new ApprovalError('APPROVAL_IN_PROGRESS', 'Another checkout attempt is already using this approval.', 409);
      }
      if (row.state_status !== 'ACTIVE') {
        throw new ApprovalError(`APPROVAL_${row.state_status}`, 'This purchase approval is not active.', 409);
      }
      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        await tx.query(
          `UPDATE approval_states SET status='EXPIRED', version=version+1, updated_at=$1 WHERE approval_id=$2 AND owner_id=$3`,
          [nowIso, approvalId, userId],
        );
        throw new ApprovalError('APPROVAL_EXPIRED', 'This purchase approval has expired.', 409);
      }

      const stateUpdate = await tx.query(
        `UPDATE approval_states
         SET status='CONSUMING', consumed_by_key=$1, version=version+1, updated_at=$2
         WHERE approval_id=$3 AND owner_id=$4 AND status='ACTIVE'
         RETURNING approval_id`,
        [idempotencyKey, nowIso, approvalId, userId],
      );
      if (stateUpdate.rowCount !== 1) {
        throw new ApprovalError('APPROVAL_ALREADY_CONSUMED', 'This purchase approval could not be reserved.', 409);
      }

      const idempotencyId = randomUUID();
      try {
        await tx.query(
          `INSERT INTO checkout_idempotency(
             idempotency_id, owner_id, idempotency_key, approval_id, proposal_id,
             request_fingerprint, status, created_at, updated_at, order_phase
           ) VALUES($1,$2,$3,$4,$5,$6,'STARTED',$7,$7,'RESERVED')`,
          [idempotencyId, userId, idempotencyKey, approvalId, proposalId, requestFingerprint, nowIso],
        );
      } catch (error) {
        if (error?.code === '23505') {
          throw new ApprovalError('APPROVAL_ALREADY_CONSUMED', 'Another checkout operation already exists for this approval.', 409);
        }
        throw error;
      }

      await append({
        actor: 'system',
        event_type: 'CHECKOUT_INITIATED',
        owner_id: userId,
        mandate_id: row.mandate_id,
        proposal_id: proposalId,
        payload: { approval_id: approvalId, idempotency_key: idempotencyKey, request_fingerprint: requestFingerprint },
      }, tx);

      return { replayed: false, idempotency: { idempotency_id: idempotencyId, idempotency_key: idempotencyKey, approval_id: approvalId } };
    });
  }

  async function finalizeConsumptionSuccess({ approvalId, userId, idempotencyId, proposal, orderId, responseBody, responseStatus = 201 }) {
    const nowIso = clock().toISOString();
    return database.transaction(async (tx) => {
      const owned = await tx.query(
        `SELECT 1 FROM checkout_idempotency i JOIN approval_states s USING(approval_id,owner_id)
         JOIN proposals p USING(proposal_id,owner_id)
         WHERE i.idempotency_id=$1 AND i.owner_id=$2 AND i.approval_id=$3 AND i.proposal_id=$4
           AND i.status='STARTED' AND i.order_phase='RECEIVED' AND i.paypal_order_id=$5
           AND p.status='ALLOWED' AND p.json=$6::jsonb AND p.paypal_order_id IS NULL
           AND s.status='CONSUMING' AND s.consumed_by_key=i.idempotency_key FOR UPDATE OF i,s,p`,
        [idempotencyId, userId, approvalId, proposal.proposal_id, orderId, JSON.stringify(proposal)]);
      if (!owned.rowCount) throw new ApprovalError('CHECKOUT_OWNERSHIP_LOST', 'Checkout reservation changed.');
      const signed = await loadApprovalRow(approvalId, userId, tx);
      if (!signed || !verifySnapshotIntegrity(signed, env).ok || signed.snapshot.user_id !== userId
        || signed.snapshot.proposal_id !== proposal.proposal_id || signed.snapshot.approval_id !== approvalId
        || signed.snapshot.proposal_version !== proposal.version
        || signed.snapshot.terms_hash !== purchaseTerms(proposal, env.PAYPAL_BUSINESS_EMAIL)) {
        throw new ApprovalError('CHECKOUT_BINDING_CHANGED', 'Order does not match the approved purchase.');
      }
      const updatedProposal = { ...proposal, status: 'ORDER_CREATED', paypal_order_id: orderId };
      await saveProposalFn(updatedProposal, tx);
      await tx.query(
        `UPDATE approval_states
         SET status='CONSUMED', consumed_at=$1, version=version+1, updated_at=$1
         WHERE approval_id=$2 AND owner_id=$3`,
        [nowIso, approvalId, userId],
      );
      await tx.query(
        `UPDATE checkout_idempotency
         SET status='ORDER_CREATED', order_phase='CONFIRMED', paypal_order_id=$1, response_status=$2, response_body=$3::jsonb, updated_at=$4
         WHERE idempotency_id=$5 AND owner_id=$6`,
        [orderId, responseStatus, JSON.stringify(responseBody), nowIso, idempotencyId, userId],
      );
      await append({
        actor: 'system',
        event_type: 'APPROVAL_CONSUMED',
        owner_id: userId,
        mandate_id: proposal.mandate_id,
        proposal_id: proposal.proposal_id,
        payload: { approval_id: approvalId, paypal_order_id: orderId },
      }, tx);
      await append({
        actor: 'system',
        event_type: 'ORDER_CREATED',
        owner_id: userId,
        mandate_id: proposal.mandate_id,
        proposal_id: proposal.proposal_id,
        payload: {
          paypal_order_id: orderId,
          approval_id: approvalId,
          sandbox_demo_payment: proposal.sandbox_demo_payment === true,
          simulated: proposal.payment_mode === 'sandbox_simulation',
        },
      }, tx);
      return updatedProposal;
    });
  }

  async function recordConsumptionFailure({ approvalId, userId, idempotencyId, proposal, errorCode, errorMessage,
    abandoned = false, ambiguous = false, unsentKey, idempotencyKey = unsentKey }) {
    const nowIso = clock().toISOString();
    return database.transaction(async (tx) => {
      const unsent = !ambiguous && unsentKey !== undefined;
      // Lock both records through the failure writes. Only this attempt can
      // invalidate its approval, and an uncertain prior outcome stays pending.
      const owned = await tx.query(
        `SELECT i.idempotency_id FROM checkout_idempotency i
         JOIN approval_states s ON s.approval_id=i.approval_id AND s.owner_id=i.owner_id
         WHERE i.idempotency_id=$1 AND i.owner_id=$2 AND i.approval_id=$3 AND i.proposal_id=$4
           AND i.idempotency_key=$5 AND i.order_phase IN ('RESERVED','DISPATCHING') AND i.status='STARTED' AND i.paypal_order_id IS NULL
           AND i.error_code IS NULL AND i.error_message IS NULL AND i.response_status IS NULL AND i.response_body IS NULL
           AND s.status='CONSUMING' AND s.consumed_at IS NULL AND s.revoked_at IS NULL AND s.consumed_by_key=i.idempotency_key
         ${abandoned ? "AND i.order_phase='RESERVED' AND i.updated_at < now()-interval '1 minute'" : ''}
         FOR UPDATE OF i, s`,
        [idempotencyId, userId, approvalId, proposal.proposal_id, idempotencyKey],
      );
      if (abandoned && !owned.rowCount) return false;
      if (owned.rowCount !== 1 || !idempotencyKey || (unsent && unsentKey !== idempotencyKey)) {
        await append({ actor: 'system', event_type: 'PAYMENT_AUTHORIZATION_REJECTED',
          owner_id: userId, mandate_id: proposal.mandate_id, proposal_id: proposal.proposal_id,
          payload: { approval_id: approvalId, error_code: errorCode, reservation_changed: true } }, tx);
        return;
      }
      if (ambiguous) {
        // Provider response was ambiguous (e.g. network timeout). Keep approval CONSUMING
        // and idempotency STARTED so retries reconcile rather than risking duplicate charges.
        await tx.query(
          `UPDATE checkout_idempotency SET order_phase='UNKNOWN', error_code=$1, error_message=$2, updated_at=$3
           WHERE idempotency_id=$4 AND owner_id=$5`,
          [errorCode, errorMessage, nowIso, idempotencyId, userId],
        );
      } else {
        await tx.query(
          `UPDATE checkout_idempotency
           SET status='FAILED', order_phase=$7, error_code=$1, error_message=$2, response_status=$8,
               response_body=$3::jsonb, updated_at=$4
           WHERE idempotency_id=$5 AND owner_id=$6`,
          [errorCode, errorMessage, JSON.stringify({ error: { code: errorCode, message: errorMessage } }), nowIso, idempotencyId, userId,
            unsent ? 'UNSENT' : 'REJECTED', abandoned || (unsent && errorCode === 'PAYMENT_AUTHORIZATION_EXPIRED') ? 409 : 502],
        );
        await tx.query(
          `UPDATE approval_states
           SET status='INVALIDATED', revocation_reason=$1, version=version+1, updated_at=$2
           WHERE approval_id=$3 AND owner_id=$4 AND status='CONSUMING'`,
          [errorCode, nowIso, approvalId, userId],
        );
      }
      await append({
        actor: 'system',
        event_type: 'CHECKOUT_FAILED',
        owner_id: userId,
        mandate_id: proposal?.mandate_id ?? null,
        proposal_id: proposal?.proposal_id ?? null,
        payload: { approval_id: approvalId, error_code: errorCode, ambiguous, ...(unsent ? { provider_request_sent: false } : {}) },
      }, tx);
      return true;
    });
  }

  async function getApproval(approvalId, userId) {
    const row = await loadApprovalRow(approvalId, userId, database);
    return publicApprovalView(row, clock());
  }

  return Object.freeze({
    createApproval,
    revalidateApproval,
    revokeApproval,
    reserveConsumptionAndIdempotency,
    finalizeConsumptionSuccess,
    recordConsumptionFailure,
    getApproval,
    listApprovalsForProposal: (proposalId, userId) => listApprovalsForProposal(proposalId, userId, { database, clock }),
    fingerprintCheckoutRequest,
  });
}
