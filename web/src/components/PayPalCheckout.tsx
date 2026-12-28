import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { money } from '../pages/MandateFields';
import { CreditCard } from 'lucide-react';
import { Facts } from './Workspace';
import { Button } from './ui';

const messages: Record<string, string> = {
  RECONCILIATION_PENDING: 'Reconciliation is pending. Check the existing payment before trying again.',
  RECONCILIATION_REQUIRED: 'Payment needs reconciliation. Review Activity before continuing.',
  CANCELLED: 'Buyer approval cancelled.',
  PROCESSING: 'Payment is processing. Check again for confirmation.',
  READY: 'Approve this proposal before continuing to PayPal.',
  ORDER_PENDING: 'Order confirmation is pending. Check the existing payment before trying again.',
  AWAITING_BUYER: 'Waiting for buyer approval at PayPal.',
  APPROVED: 'Buyer approval received. Confirm the amount to finish this Sandbox payment.',
  PENDING: 'Payment confirmation is pending. Check again for the latest result.',
  COMPLETED: 'Sandbox payment completed.',
  FAILED: 'Sandbox payment failed. Review the details in Activity.',
  REFUNDED: 'Sandbox payment refunded.',
  PARTIALLY_REFUNDED: 'Sandbox payment partially refunded.',
  REVERSED: 'Sandbox payment reversed.',
};

type Payment = Awaited<ReturnType<typeof api.paymentStatus>>;

export default function PayPalCheckout({ id, approval, cancelled = false }: {
  id: string; approval?: string; cancelled?: boolean;
}) {
  const [payment, set] = useState<Payment>();
  const [error, fail] = useState('');
  const [busy, wait] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    let active = true;
    api.paymentStatus(id).then(p => { if (active) set(p); })
      .catch(() => { if (active) fail('Unable to check this payment.'); });
    return () => { active = false; };
  }, [id]);

  async function act(action: 'check' | 'start' | 'capture') {
    if (lock.current) return;
    lock.current = true;
    wait(true); fail('');
    try {
      if (action === 'start' && approval) await api.createCheckout(id, { approval_id: approval });
      if (action === 'capture' && payment?.paypal_order_id) {
        const result = await api.capture(id, payment.paypal_order_id);
        if (!['CAPTURED', 'CAPTURE_PENDING','PENDING'].includes(result.status))
          fail('Payment could not be confirmed. Review the payment status and approval.');
      }
      set(await api.paymentStatus(id));
    } catch {
      fail('Unable to confirm this payment. Check its status before continuing.');
    } finally { lock.current = false; wait(false); }
  }

  const state = payment?.status;
  if (state === 'UNAVAILABLE') return <Button disabled>Payment unavailable</Button>;
  let link: URL | undefined;
  try { if (payment?.approve_url) link = new URL(payment.approve_url); } catch { /* unavailable */ }
  return <div className="sandbox-payment">
    <CreditCard aria-hidden="true"/><h3>PayPal Sandbox</h3>
    <p>No real money is transferred. Nothing will be shipped. Transaction and audit records are retained.</p>
    {cancelled && <p>Buyer approval cancelled. You can check the existing order below.</p>}
    {payment && payment.total != null && <Facts rows={[['Product',payment.sku || 'Unavailable'],['Variant',payment.variant || 'Unavailable'],['Total',money(payment.total)+' USD']]}/>}
    {error && <p role="alert">{error}</p>}
    <p role="status">{busy || (!state && !error) ? 'Checking payment…' :
      state && !(state === 'READY' && approval) ? messages[state] ?? 'Payment unavailable' : ''}</p>
    {!error && state === 'READY' && approval &&
      <Button disabled={busy} onClick={() => act('start')}>Create Sandbox order</Button>}
    {!error && state === 'AWAITING_BUYER' && link?.origin === 'https://www.sandbox.paypal.com' &&
      link.pathname === '/checkoutnow' && link.searchParams.get('token') === payment?.paypal_order_id &&
      <a href={link.href} referrerPolicy="no-referrer">Approve at PayPal Sandbox</a>}
    {!error && state === 'APPROVED' &&
      <Button disabled={busy} onClick={() => act('capture')}>Confirm Sandbox payment</Button>}
    {(error || (state && state !== 'READY')) &&
      <Button variant="outline" disabled={busy} onClick={() => act('check')}>Check payment status</Button>}
  </div>;
}
