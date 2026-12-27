import { randomUUID } from 'node:crypto';
import { ApprovalError, loadApprovalRow } from '../approvals/service.js';
import { purchaseTerms, verifySnapshotIntegrity } from '../approvals/snapshot.js';
import { toCents } from '../money.js';
import { purchaseEvidenceFor } from '../policy/engine.js';

export class PaymentAuthorizationExpired extends Error {
  constructor() {
    super('Payment authorization is no longer current. Refresh the listing and obtain fresh approval.');
    this.code = 'PAYMENT_AUTHORIZATION_EXPIRED';
  }
}

const deadline = Symbol('payment deadline');
const listingAge = 15 * 60_000;
const day = 24 * 60 * 60_000;

// Mirror validateTrust and validateMaterialFields. Only shorten the validity of an
// ALLOW decision, using both the signed listing and the just-resolved registry data.
function validUntil({ mandate, proposal, catalogue }) {
  let end = Date.parse(mandate.expires_at);
  function include(timestamp, age = 0) {
    end = Math.min(end, Date.parse(timestamp) + age);
  }
  function fields(record) {
    for (const key of ['price_cents', 'currency', 'url', 'category', 'specifications']) {
      const field = record?.field_provenance?.fields?.[key];
      if (!field || (key === 'specifications' && field.status === 'unknown' && field.value == null)) continue;
      include(field.observed_at ?? field.observed_at_utc, listingAge);
      if (field.expires_at_utc != null) include(field.expires_at_utc);
    }
  }
  for (const { sku } of proposal.items) {
    const product = catalogue.get(sku);
    if (!product) return NaN;
    const current = purchaseEvidenceFor([product])[sku];
    for (const record of [current, proposal.evidence?.purchase_evidence?.[sku]]) {
      if (!record?.trust_evidence) return NaN;
      if (record.observed_at != null) include(record.observed_at, listingAge);
      for (const [kind, age] of [['website_evidence', 30 * day], ['seller_evidence', 7 * day]]) {
        const evidence = record.trust_evidence[kind];
        if (!evidence) return NaN;
        include(evidence.expires_at_utc);
        include(evidence.verified_at_utc, age);
        include(evidence.listing_observed_at_utc, listingAge);
        include(evidence.listing_snapshot_observed_at_utc, listingAge);
      }
      fields(record);
    }
  }
  fields(proposal.evidence);
  if (proposal.payment_observation) {
    include(proposal.payment_observation.captured_at, listingAge);
    fields(proposal.payment_observation);
  }
  return end;
}

// evaluatePurchase supplies the resolved catalogue here. The symbol stays local
// to the decision and is never serialized into approval snapshots or API responses.
export function withPaymentDeadline(policy) {
  return async args => {
    const result = await policy(args);
    return result.decision === 'ALLOW' ? { ...result, [deadline]: validUntil(args) } : result;
  };
}

export function authorizationDeadline(decision, approval) {
  return Math.min(decision[deadline], approval ? new Date(approval.expires_at).getTime() : Infinity);
}

export function dispatchGuard(clock, end) {
  const check = () => {
    if (!(clock().getTime() < end)) throw new PaymentAuthorizationExpired();
  };
  check();
  return check;
}

function conflict() {
  throw new ApprovalError('PAYMENT_ATTEMPT_CHANGED', 'The payment attempt changed. Check its current status.');
}

function exactAmount(amount, proposal) {
  try {
    return amount?.currency_code === proposal.currency && toCents(amount.value) === proposal.total_cents;
  } catch { return false; }
}

// Only the enrolled USD store is supported. PayPal requires item_total for
// priced lines. Optional zero amounts may be absent, never null or malformed.
const zeroComponents = ['shipping','tax_total','handling','insurance','shipping_discount','discount'];
export function matchesFinancialTerms(unit, p) {
  const breakdown = unit?.amount?.breakdown;
  if (p.currency !== 'USD' || p.shipping_cents !== 0 || p.tax_cents !== 0 ||
      p.payable_charges_known !== true || p.payable_total_cents !== p.total_cents ||
      !Number.isSafeInteger(p.total_cents) || p.total_cents <= 0 || !exactAmount(unit?.amount, p) ||
      !breakdown || !exactAmount(breakdown.item_total, p) ||
      Object.keys(breakdown).some(key => key !== 'item_total' && !zeroComponents.includes(key)) ||
      !Array.isArray(unit.items) || !p.items?.length || unit.items.length !== p.items.length) return false;
  const zero = { currency: p.currency, total_cents: 0 };
  for (const name of zeroComponents) {
    if (Object.hasOwn(breakdown, name) && !exactAmount(breakdown[name], zero)) return false;
  }
  let subtotal = 0;
  for (const [index, item] of p.items.entries()) {
    const line = unit.items[index];
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 ||
      !Number.isSafeInteger(item.unit_price_cents) || item.unit_price_cents < 0 ||
      line?.sku !== item.sku || line.quantity !== String(item.quantity) ||
      (line.variant != null && line.variant !== item.variant) ||
      (line.variant_id != null && line.variant_id !== item.variant) ||
      (Object.hasOwn(line, 'tax') && !exactAmount(line.tax, zero)) ||
      !exactAmount(line.unit_amount, { currency: p.currency, total_cents: item.unit_price_cents })) return false;
    subtotal += item.quantity * item.unit_price_cents;
  }
  return subtotal === p.total_cents;
}

// Also used for completed orders. Historical verification must not depend on today's
// mandate, stock, registry heads or approval lifetime.
export function matchesIdentity(order, proposal, payee) {
  const units = order?.purchase_units;
  if (!Array.isArray(units) || units.length !== 1 || !units[0] || !payee?.trim()
    || order.id !== proposal.paypal_order_id) return false;
  const unit = units[0];
  if (unit.invoice_id !== proposal.proposal_id || unit.custom_id !== proposal.proposal_id
    || (unit.reference_id != null && unit.reference_id !== proposal.proposal_id)
    || typeof unit.payee?.email_address !== 'string' || unit.payee.email_address.toLowerCase() !== payee.toLowerCase()
    || (order.payee != null && (typeof order.payee.email_address !== 'string'
      || order.payee.email_address.toLowerCase() !== payee.toLowerCase()))) return false;
  return true;
}

export function matchesOrder(order, proposal, payee, completed = false) {
  if (!matchesIdentity(order, proposal, payee) || order.status !== (completed ? 'COMPLETED' : 'APPROVED')) return false;
  const unit = order.purchase_units[0];
  if (!matchesFinancialTerms(unit, proposal)) return false;
  const captures = unit.payments?.captures;
  if (!completed) return captures == null || (Array.isArray(captures) && captures.length === 0);
  return Array.isArray(captures) && captures.length === 1 && captures[0]?.status === 'COMPLETED'
    && captures[0].final_capture !== false && typeof captures[0].id === 'string'
    && !!captures[0].id.trim() && exactAmount(captures[0].amount, proposal);
}

export function paymentAttempts({ database, append, approvalService, clock, env }) {
  // Lock only during local checks and transitions. Never call the provider in this transaction.
  async function lock(tx, p, owner) {
    const proposal = await tx.query(
      `SELECT 1 FROM proposals WHERE proposal_id=$1 AND owner_id=$2 AND status=$3
       AND paypal_order_id IS NOT DISTINCT FROM $4 AND json=$5::jsonb FOR UPDATE`,
      [p.proposal_id, owner, p.status, p.paypal_order_id ?? null, JSON.stringify(p)]);
    if (!proposal.rowCount) conflict();
    const { rows } = await tx.query(
      `SELECT i.*, s.status AS approval_status FROM checkout_idempotency i
       JOIN approval_states s ON s.approval_id=i.approval_id AND s.owner_id=i.owner_id
         AND s.consumed_by_key=i.idempotency_key AND s.revoked_at IS NULL
       WHERE i.proposal_id=$1 AND i.owner_id=$2 AND i.status IN ('STARTED','ORDER_CREATED')
       AND i.paypal_order_id IS NOT DISTINCT FROM $3 FOR UPDATE OF i,s`,
      [p.proposal_id, owner, p.paypal_order_id ?? null]);
    if (rows.length !== 1) conflict();
    const record = rows[0];
    if (p.status === 'ALLOWED') {
      if (record.status !== 'STARTED' || record.approval_status !== 'CONSUMING'
        || record.error_code != null || record.response_body != null || p.paypal_order_id != null) conflict();
    } else if (record.status !== 'ORDER_CREATED' || record.approval_status !== 'CONSUMED'
      || record.order_phase !== 'CONFIRMED') conflict();
    return record;
  }

  async function validate(tx, p, owner, row, operation) {
    const current = await tx.query('SELECT 1 FROM mandates WHERE mandate_id=$1 AND owner_id=$2 FOR SHARE',
      [p.mandate_id, owner]);
    if (!current.rowCount) conflict();
    const { snapshot, policyDecision } = await approvalService.revalidateApproval({
      approvalId: row.approval_id, userId: owner, proposalId: p.proposal_id, executor: tx,
      allowedProposalStatuses: [p.status], operation,
    });
    const end = authorizationDeadline(policyDecision, snapshot);
    dispatchGuard(clock, end);
    return end;
  }

  async function checkout(p, owner, id, first) {
    return database.transaction(async tx => {
      const row = await lock(tx, p, owner);
      if (row.idempotency_id !== id || row.order_phase !== (first ? 'RESERVED' : 'DISPATCHING')) conflict();
      const end = await validate(tx, p, owner, row, 'checkout');
      if (first) await tx.query("UPDATE checkout_idempotency SET order_phase='DISPATCHING', updated_at=now() WHERE idempotency_id=$1", [id]);
      return end;
    });
  }

  async function received(owner, id, orderId) {
    if (typeof orderId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(orderId)) conflict();
    const result = await database.query(
      `UPDATE checkout_idempotency SET order_phase='RECEIVED', paypal_order_id=$3, updated_at=now()
       WHERE owner_id=$1 AND idempotency_id=$2 AND status='STARTED' AND order_phase='DISPATCHING'
       AND paypal_order_id IS NULL RETURNING idempotency_id`, [owner, id, orderId]);
    if (!result.rowCount) conflict();
  }

  async function reserve(p, owner) {
    const attempt = randomUUID();
    const result = await database.query(
      `UPDATE checkout_idempotency SET capture_attempt=$4, capture_phase='RESERVED', updated_at=now()
       WHERE owner_id=$1 AND proposal_id=$2 AND paypal_order_id=$3 AND status='ORDER_CREATED'
       AND order_phase='CONFIRMED' AND (capture_phase IS NULL OR capture_phase IN ('UNSENT','REJECTED')
         OR (capture_phase='RESERVED' AND updated_at < now()-interval '1 minute'))
       RETURNING capture_attempt`, [owner, p.proposal_id, p.paypal_order_id, attempt]);
    return result.rowCount ? attempt : null;
  }

  async function dispatch(p, owner, attempt, first, checks) {
    return database.transaction(async tx => {
      const row = await lock(tx, p, owner);
      if (row.capture_attempt !== attempt || row.capture_phase !== (first ? 'RESERVED' : 'DISPATCHING')) conflict();
      const end = await validate(tx, p, owner, row, 'capture');
      if (!first) return { end };
      const pending = { ...p, status: 'CAPTURE_PENDING', capture_checks: checks };
      await tx.query("UPDATE checkout_idempotency SET capture_phase='DISPATCHING', updated_at=now() WHERE idempotency_id=$1", [row.idempotency_id]);
      await tx.query("UPDATE proposals SET status='CAPTURE_PENDING',json=$1 WHERE proposal_id=$2 AND owner_id=$3",
        [pending, p.proposal_id, owner]);
      return { pending, end };
    });
  }

  async function failure(p, owner, attempt, outcome) {
    await database.transaction(async tx => {
      const row = await lock(tx, p, owner);
      if (row.capture_attempt !== attempt || !['RESERVED','DISPATCHING'].includes(row.capture_phase)) conflict();
      const phase = outcome === 'unsent' ? 'UNSENT' : outcome === 'rejected' ? 'REJECTED' : 'UNKNOWN';
      if (phase !== 'UNKNOWN' && p.status === 'CAPTURE_PENDING') {
        await tx.query("UPDATE proposals SET status='ORDER_CREATED',json=$1 WHERE proposal_id=$2 AND owner_id=$3",
          [{ ...p, status: 'ORDER_CREATED' }, p.proposal_id, owner]);
      }
      await tx.query('UPDATE checkout_idempotency SET capture_phase=$1, updated_at=now() WHERE idempotency_id=$2',
        [phase, row.idempotency_id]);
      await append({ actor: 'system', owner_id: owner, mandate_id: p.mandate_id, proposal_id: p.proposal_id,
        event_type: 'CAPTURE_ATTEMPT_FAILED', payload: { outcome: phase, attempt } }, tx);
    });
  }

  async function complete(p, owner, order, attempt, transaction) {
    if (!matchesOrder(order, p, env.PAYPAL_BUSINESS_EMAIL, true)) conflict();
    const finalize = tx => settle(tx, p, owner, order.purchase_units[0].payments.captures[0], attempt, false);
    return transaction ? finalize(transaction) : database.transaction(finalize);
  }

  // A provider-confirmed movement can already have been refunded when first
  // observed. Close the original attempt without authorizing another dispatch.
  async function settle(tx, p, owner, capture, attempt, review) {
    const row = await lock(tx, p, owner);
    if (!row.capture_attempt || (attempt && row.capture_attempt !== attempt)
      || !['DISPATCHING','UNKNOWN'].includes(row.capture_phase)) conflict();
    const approval = await loadApprovalRow(row.approval_id, owner, tx);
    const snapshot = approval?.snapshot;
    if (!approval || !verifySnapshotIntegrity(approval, env).ok || snapshot.user_id !== owner
      || snapshot.approval_id !== row.approval_id || snapshot.proposal_id !== p.proposal_id
      || snapshot.proposal_version !== p.version || snapshot.terms_hash !== purchaseTerms(p, env.PAYPAL_BUSINESS_EMAIL)) conflict();
    const status = review ? 'PAYMENT_REVIEW' : 'CAPTURED';
    const finalized = { ...p, status, capture, captured_at: capture.create_time ?? clock().toISOString() };
    await tx.query("UPDATE proposals SET status=$4,json=$1 WHERE proposal_id=$2 AND owner_id=$3",
      [finalized, p.proposal_id, owner, status]);
    await tx.query("UPDATE checkout_idempotency SET status='COMPLETED',capture_phase='CONFIRMED',updated_at=now() WHERE idempotency_id=$1",
      [row.idempotency_id]);
    await append({ actor: 'system', owner_id: owner, mandate_id: p.mandate_id, proposal_id: p.proposal_id,
      event_type: review ? 'PAYMENT_DISCREPANCY' : 'PAYMENT_CAPTURED', payload: { capture_id: capture.id, reconciled: !attempt,
        simulated: p.simulated === true, total_cents: toCents(capture.amount.value), currency: capture.amount.currency_code } }, tx);
    return { status, capture, checks: p.capture_checks };
  }

  return { checkout, received, reserve, dispatch, failure, complete, settle };
}
