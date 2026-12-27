import { refundCapture } from '../payments/refunds.js';
import { ready } from './sandbox.js';
import { reconcile } from '../payments/reconcile.js';

const events = new Set(['CHECKOUT.ORDER.APPROVED', 'CHECKOUT.ORDER.COMPLETED',
  ...['PENDING','COMPLETED','DECLINED','DENIED','REFUNDED','REVERSED'].map(s => 'PAYMENT.CAPTURE.' + s)]);
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

function transmission(req) {
  const result = {};
  for (const name of ['auth_algo','cert_url','transmission_id','transmission_sig','transmission_time']) {
    const value = req.get('paypal-' + name.replaceAll('_','-'));
    if (!value || /[\s,]/.test(value)) return null;
    result[name] = value;
  }
  if (!Number.isFinite(Date.parse(result.transmission_time)) ||
    !/^https:\/\/api(?:-m)?\.sandbox\.paypal\.com\/v1\/notifications\/certs\/[\w-]+$/.test(result.cert_url)) return null;
  return result;
}


export function webhook(deps) {
  const { database, paypal, env } = deps;
  return async (req, res) => {
    if (!ready(env)) return res.sendStatus(503);
    const e = req.body;
    const headers = transmission(req);
    if (!headers || !validId(e?.id) || !events.has(e.event_type) || !validId(e.resource?.id)) return res.sendStatus(400);
    try {
      if (!await paypal.verifyWebhook(e, headers)) return res.sendStatus(403);
      if ((await database.query('SELECT 1 FROM paypal_webhook_events WHERE event_id=$1', [e.id])).rowCount)
        return res.sendStatus(204);
      const resource = e.resource;
      let expectedCapture;
      let id = e.event_type.startsWith('CHECKOUT.ORDER.') ? resource.id : resource.supplementary_data?.related_ids?.order_id;
      if (e.event_type === 'PAYMENT.CAPTURE.REFUNDED') {
        const captureId = refundCapture(resource);
        if (!validId(captureId)) return res.sendStatus(400);
        const known = await database.query('SELECT paypal_order_id FROM checkout_idempotency WHERE provider_capture_id=$1', [captureId]);
        const bound = known.rows[0]?.paypal_order_id;
        if (id && bound && id !== bound) return res.sendStatus(409);
        id ??= bound;
        if (!id) {
          const detail = await paypal.getCapture(captureId);
          if (detail?.id !== captureId) return res.sendStatus(503);
          id = detail.supplementary_data?.related_ids?.order_id;
        }
        if (!id) return res.sendStatus(503);
        expectedCapture = captureId;
      }
      if (!validId(id)) return res.sendStatus(400);
      const result = await database.query(`SELECT p.json FROM proposals p JOIN checkout_idempotency i
        ON i.proposal_id=p.proposal_id AND i.owner_id=p.owner_id AND i.paypal_order_id=p.paypal_order_id
        WHERE i.paypal_order_id=$1 AND i.order_phase='CONFIRMED'`, [id]);
      if (result.rowCount !== 1) return res.sendStatus(503);
      const p = result.rows[0].json;
      if (p.source !== 'protected' || !p.sandbox_only || p.merchant_id !== 'demo:store') return res.sendStatus(409);
      const outcome = await reconcile({ ...deps, expectedCapture }, p, e);
      return res.sendStatus(outcome.retry ? 503 : 204);
    } catch (error) {
      return res.sendStatus(error.status === 409 ? 409 : 503);
    }
  };
}
