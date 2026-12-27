import { origin } from '../paypal/sandbox.js';
import { toCents } from '../money.js';

export function mismatch() {
  throw Object.assign(new Error('Payment evidence does not match'), { status: 409 });
}

export function refundCapture(resource) {
  const id = resource?.supplementary_data?.related_ids?.capture_id;
  const links = resource?.links?.filter(link => link.rel === 'up') ?? [];
  const prefix = origin + '/v2/payments/captures/';
  const linked = links[0]?.href?.startsWith(prefix) ? links[0].href.slice(prefix.length) : null;
  if (links.length > 1 || (links.length && !linked) || (id && linked && id !== linked)) mismatch();
  return id ?? linked;
}

export function checkRecipient(resource, p, payee) {
  if ((resource.invoice_id && resource.invoice_id !== p.proposal_id)
    || (resource.custom_id && resource.custom_id !== p.proposal_id)
    || (resource.payee && resource.payee.email_address?.toLowerCase() !== payee.toLowerCase())
    || (resource.supplementary_data?.related_ids?.order_id &&
      resource.supplementary_data.related_ids.order_id !== p.paypal_order_id)) mismatch();
}

export function cents(amount) {
  if (!amount || typeof amount.value !== 'string' || !amount.currency_code) throw Error('Missing amount');
  return toCents(amount.value);
}

export function validateRefund(refund, resource, capture, p, payee) {
  if (!refund?.status || !refundCapture(refund)) throw Error('Missing refund evidence');
  // Refund invoice IDs may be different from the original invoice.
  if (refund.id !== resource.id || refundCapture(refund) !== capture.id ||
      refund.amount?.currency_code !== capture.amount.currency_code || refund.amount.currency_code !== p.currency ||
      (refund.payee && refund.payee.email_address?.toLowerCase() !== payee.toLowerCase()) ||
      (refund.supplementary_data?.related_ids?.order_id && refund.supplementary_data.related_ids.order_id !== p.paypal_order_id))
    mismatch();
  const amount = cents(refund.amount);
  if (amount <= 0 || amount > cents(capture.amount) || (resource.amount &&
      (resource.amount.currency_code !== p.currency || cents(resource.amount) !== amount))) mismatch();
  if (!['COMPLETED','PENDING','FAILED','CANCELLED'].includes(refund.status)) throw Error('Unknown refund status');
  return { id: refund.id, amount, currency: p.currency, status: refund.status };
}

// The checkout row is already locked. A completed refund is immutable even
// when another delivery read a pending snapshot before this transaction.
export async function saveRefund(tx, refund, capture) {
  const prior = await tx.query('SELECT status FROM paypal_refunds WHERE refund_id=$1 AND capture_id=$2', [refund.id, capture.id]);
  const saved = await tx.query(`INSERT INTO paypal_refunds AS r(refund_id,capture_id,currency,amount_cents,status)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT (refund_id) DO UPDATE SET status =
      CASE WHEN r.status='COMPLETED' OR excluded.status='PENDING' THEN r.status ELSE excluded.status END
    WHERE r.capture_id=excluded.capture_id AND r.currency=excluded.currency AND r.amount_cents=excluded.amount_cents
    RETURNING status`, [refund.id, capture.id, refund.currency, refund.amount, refund.status]);
  if (!saved.rowCount) mismatch();
  const total = await tx.query(`SELECT COALESCE(sum(amount_cents),0) AS cents FROM paypal_refunds
    WHERE capture_id=$1 AND status='COMPLETED'`, [capture.id]);
  const refunded = Number(total.rows[0].cents);
  if (!Number.isSafeInteger(refunded) || refunded > cents(capture.amount)) mismatch();
  const status = saved.rows[0].status;
  return { refunded, status, changed: prior.rows[0]?.status !== status };
}
