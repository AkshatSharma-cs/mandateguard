import { matchesIdentity, matchesFinancialTerms } from './attempts.js';
import { cents, checkRecipient, mismatch, saveRefund, validateRefund } from './refunds.js';

const ranks = { APPROVED: 1, PENDING: 2, FAILED: 3, COMPLETED: 4, PARTIALLY_REFUNDED: 5, REFUNDED: 6, REVERSED: 7 };
const retry = () => { throw Error('Provider state not available yet'); };
const settled = state => ranks[state] >= ranks.COMPLETED;
const audit = (p, event_type, payload) => ({
  actor: 'system', owner_id: p.owner_id, proposal_id: p.proposal_id, mandate_id: p.mandate_id, event_type, payload,
});

// The event only identifies resources. Never follow a supplied URL or hold
// locks while fetching the authoritative order, capture and individual refund.
async function observe({ paypal, env, expectedCapture }, p, event, refundId) {
  const order = await paypal.getOrder(p.paypal_order_id);
  const payee = env.PAYPAL_BUSINESS_EMAIL;
  if (!order?.purchase_units?.length || !order.status) retry();
  if (order.intent !== 'CAPTURE' || !matchesIdentity(order, p, payee)) mismatch();
  const unit = order.purchase_units[0];
  const captures = unit.payments?.captures ?? [];
  const type = event?.event_type ?? '';
  const resource = event?.resource;
  if (!Array.isArray(captures) || captures.length > 1) mismatch();
  const capture = captures[0];
  if (!capture) {
    if (p.status !== 'ORDER_CREATED' || order.status !== 'APPROVED' || type.startsWith('PAYMENT.') || type.endsWith('.COMPLETED') || refundId) retry();
    return { state: 'APPROVED' };
  }
  if (!capture.id || !['APPROVED','COMPLETED'].includes(order.status)) retry();
  if ((expectedCapture && expectedCapture !== capture.id) ||
    (type.startsWith('PAYMENT.') && !refundId && resource.id !== capture.id)) mismatch();
  const detail = await paypal.getCapture(capture.id);
  if (!detail?.status || !detail.id) retry();
  if (detail.id !== capture.id) mismatch();
  for (const source of [capture, detail]) checkRecipient(source, p, payee);
  if (resource && !refundId) checkRecipient(resource, p, payee);
  const amount = cents(detail.amount);
  if (capture.amount && (capture.amount.currency_code !== detail.amount.currency_code ||
      cents(capture.amount) !== amount)) retry();
  if (type.startsWith('PAYMENT.') && !refundId && resource.amount &&
      (resource.amount.currency_code !== detail.amount.currency_code || cents(resource.amount) !== amount)) mismatch();

  let state = detail.status;
  if (['DECLINED','DENIED'].includes(state)) state = 'FAILED';
  if (!Object.hasOwn(ranks, state) || state === 'APPROVED') retry();
  if (type === 'PAYMENT.CAPTURE.REVERSED') {
    if (!['REFUNDED','REVERSED'].includes(state)) retry();
    state = 'REVERSED';
  }
  if (type.endsWith('.COMPLETED') && !settled(state)) retry();
  if (settled(capture.status) && ranks[capture.status] > ranks[state]) retry();
  if (/\.(DENIED|DECLINED)$/.test(type) && state === 'PENDING') retry();
  if (settled(state) && (order.status !== 'COMPLETED' || !settled(capture.status))) retry();
  if (!unit.amount?.breakdown?.item_total || !Array.isArray(unit.items)) retry();
  const discrepancy = !matchesFinancialTerms(unit, p) || amount !== p.total_cents ||
    detail.amount.currency_code !== p.currency || detail.final_capture === false || capture.final_capture === false
    ? { amount: unit.amount, items: unit.items, capture_amount: detail.amount } : null;
  const refund = refundId ? validateRefund(await paypal.getRefund(refundId), resource ?? { id: refundId },
    detail, p, payee) : null;
  if (refund && !settled(state)) retry();
  return { state, capture: detail, discrepancy, refund };
}

async function markPending({ database, append }, p, key, event) {
  await database.transaction(async tx => {
    const result = await tx.query(`UPDATE checkout_idempotency SET reconciliation_pending=array_append(reconciliation_pending,$4)
      WHERE owner_id=$1 AND proposal_id=$2 AND paypal_order_id=$3 AND order_phase='CONFIRMED'
        AND NOT ($4=ANY(reconciliation_pending))
        AND NOT EXISTS (SELECT 1 FROM paypal_webhook_events WHERE event_id=$5)
      RETURNING idempotency_id`, [p.owner_id, p.proposal_id, p.paypal_order_id, key, event?.id ?? null]);
    if (result.rowCount) await append(audit(p, 'PAYMENT_RECONCILIATION_REQUIRED', { reason: 'PROVIDER_EVIDENCE_UNAVAILABLE' }), tx);
  });
}

export async function reconcile(deps, p, event, attempt) {
  const { database, attempts, append } = deps;
  let refundId = event?.event_type === 'PAYMENT.CAPTURE.REFUNDED' ? event.resource.id : null;
  if (!event) {
    const pending = await database.query(`SELECT reconciliation_pending FROM checkout_idempotency
      WHERE owner_id=$1 AND proposal_id=$2 AND paypal_order_id=$3`, [p.owner_id, p.proposal_id, p.paypal_order_id]);
    refundId = pending.rows[0]?.reconciliation_pending.find(k => k.startsWith('refund:'))?.slice(7);
  }
  const key = refundId ? 'refund:' + refundId : 'capture';
  let observed;
  try { observed = await observe(deps, p, event, refundId); }
  catch (error) {
    if (error.status !== 409) await markPending(deps, p, key, event);
    throw error;
  }

  return database.transaction(async tx => {
    const { capture, refund, discrepancy } = observed;
    const result = await tx.query(`SELECT p.json, i.* FROM proposals p JOIN checkout_idempotency i
      ON p.owner_id=i.owner_id AND p.proposal_id=i.proposal_id AND p.paypal_order_id=i.paypal_order_id
      WHERE p.owner_id=$1 AND p.proposal_id=$2 AND p.paypal_order_id=$3 AND i.order_phase='CONFIRMED'
      FOR UPDATE OF p,i`, [p.owner_id, p.proposal_id, p.paypal_order_id]);
    const row = result.rows[0];
    if (!row || (row.json.capture?.id && row.json.capture.id !== capture?.id)
      || (row.provider_capture_id && row.provider_capture_id !== capture?.id)
      || (attempt && row.capture_attempt !== attempt)) mismatch();
    if (capture && (!row.capture_attempt || !['UNKNOWN','DISPATCHING','CONFIRMED'].includes(row.capture_phase))) mismatch();

    if (event && refund?.status !== 'PENDING') {
      const inserted = await tx.query(`INSERT INTO paypal_webhook_events(event_id,event_type,order_id)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [event.id, event.event_type, p.paypal_order_id]);
      if (!inserted.rowCount) return { status: 'DUPLICATE' };
    }
    if (capture && !row.provider_capture_id) {
      await tx.query('UPDATE checkout_idempotency SET provider_capture_id=$1 WHERE idempotency_id=$2',
        [capture.id, row.idempotency_id]);
    }
    const prior = row.provider_state ?? (row.json.status === 'CAPTURED' ? 'COMPLETED' : null);
    let state = observed.state;
    let refunded = Number(row.refunded_cents);
    const pending = new Set(row.reconciliation_pending);
    pending.delete('capture');
    let refundChanged = false;
    if (refund) {
      const ledger = await saveRefund(tx, refund, capture);
      refundChanged = ledger.changed;
      if (ledger.status === 'PENDING') pending.add(key);
      else pending.delete(key);
      refunded = Math.max(refunded, ledger.refunded);
      if (refunded && state === 'COMPLETED') state = 'PARTIALLY_REFUNDED';
      if (refunded === cents(capture.amount) && state !== 'REVERSED') state = 'REFUNDED';
    }
    if (prior && ranks[prior] > ranks[state]) state = prior;
    if (state === 'REFUNDED') refunded = cents(capture.amount);
    const review = row.financial_discrepancy ?? discrepancy;
    const closing = settled(state) && row.capture_phase !== 'CONFIRMED';
    if (closing) {
      if (row.json.status !== 'CAPTURE_PENDING' || !settled(observed.state)) mismatch();
      await attempts.settle(tx, row.json, p.owner_id, { ...capture, status: state }, attempt, !!review);
    }
    const changed = refundChanged || closing || prior !== state || refunded !== Number(row.refunded_cents) ||
      (!!review !== !!row.financial_discrepancy) || JSON.stringify([...pending]) !== JSON.stringify(row.reconciliation_pending);
    if (changed) {
      await tx.query(`UPDATE checkout_idempotency SET provider_state=$1,refunded_cents=$2,
        financial_discrepancy=$3,reconciliation_pending=$4,updated_at=now() WHERE idempotency_id=$5`,
      [state, refunded, review ?? null, [...pending], row.idempotency_id]);
      if (settled(state)) {
        await tx.query(`UPDATE proposals SET json=json || $1::jsonb
          WHERE proposal_id=$2 AND owner_id=$3`, [{ payment_status: state, refunded_cents: refunded,
          financial_review: !!review, capture: { ...(row.json.capture ?? capture), status: state } }, p.proposal_id, p.owner_id]);
      }
      const eventType = review ? 'PAYMENT_FINANCIAL_REVIEW' : pending.size ? 'PAYMENT_RECONCILIATION_REQUIRED' : 'PAYMENT_SANDBOX_' + state;
      await append(audit(p, eventType, {
        status: state, paypal_order_id: p.paypal_order_id, capture_id: capture?.id, total_cents: capture ? cents(capture.amount) : p.total_cents,
        currency: capture?.amount.currency_code ?? p.currency, refunded_cents: refunded, refund_id: refund?.id,
        refund_status: refund?.status, webhook_event_id: event?.id, reconciliation_required: !!pending.size || !!review,
      }), tx);
    }
    return { status: review || pending.size ? 'RECONCILIATION_REQUIRED' : state,
      provider_state: state, refunded_cents: refunded, retry: pending.has(key) };
  });
}
