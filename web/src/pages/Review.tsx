import { useEffect, useState } from 'react';
import { Results, type PresentedOffer } from '../components/ShoppingResults';
import './shop.css';
import PayPalCheckout from '../components/PayPalCheckout';
import { api } from '../api/client';
import { Button } from '../components/ui';
import type { Candidate, Mandate, Proposal, PurchaseApproval, RunResult } from '../types';
import { Limits, money, when } from './MandateFields';

function trustStatus(candidate: Candidate) {
  const trust = candidate.checks?.filter(c => c.code === 'TRUST_EVIDENCE' && c.source === 'deterministic');
  return trust?.length ? trust.every(c => c.passed === true) : undefined;
}

function verification(candidate: Candidate) {
  const trusted = trustStatus(candidate);
  const controlled = candidate.observation.source === 'curated' && candidate.product_id.startsWith('demo-');
  if (controlled) return trusted === true ? 'Controlled demo registry verified · no independent merchant verification' : 'Controlled demo registry verification failed';
  return trusted == null ? 'Verification unavailable' : trusted ? 'Website and seller evidence verified for this evaluation' : 'Verification failed';
}

function confirmed(p: Proposal) {
  return p.sandbox_only && p.merchant_id === 'demo:store' && p.payable_charges_known &&
    p.payable_total_cents === p.total_cents && p.shipping_cents === 0 && p.tax_cents === 0;
}

function Approval({ proposal }: { proposal: Proposal }) {
  const [records, setRecords] = useState<PurchaseApproval[]>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const active = records?.find(r => r.status === 'ACTIVE');
  async function refresh() {
    setBusy(true); fail('');
    try { setRecords((await api.listApprovals(proposal.proposal_id)).approvals); }
    catch (err) { fail(err instanceof Error ? err.message : 'Unable to check approval.'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void refresh(); }, [proposal.proposal_id]);
  async function change() {
    setBusy(true);
    try {
      const { approval } = active ? await api.revokeApproval(active.approval_id) : await api.createApproval(proposal.proposal_id);
      setRecords([approval, ...(records ?? []).filter(a => a.approval_id !== approval.approval_id)]);
    } catch (err) { fail(err instanceof Error ? err.message : 'Unable to update approval.'); }
    finally { setBusy(false); }
  }
  if (error) return <p role="alert">{error} <button onClick={refresh}>Refresh status</button></p>;
  if (busy || !records) return <p role="status">Checking approval…</p>;
  if (records.some(r => ['CONSUMED', 'CONSUMING'].includes(r.status))) return confirmed(proposal) ? <PayPalCheckout id={proposal.proposal_id} /> : <p>Approval already used or in progress. Check Activity.</p>;
  return <>
    <p role="status">{active ? 'Approved' + (active.expires_at ? ' until ' + when(active.expires_at) : '')
      : records.length ? 'Previous approval ' + records[0].status.toLowerCase() + '.' : 'Approval applies only to this proposal. No payment will be taken.'}</p>
    <Button onClick={change} variant={active ? 'outline' : 'primary'}>{active ? 'Revoke approval' : 'Approve proposal'}</Button>
    {confirmed(proposal) && <PayPalCheckout id={proposal.proposal_id} approval={active?.approval_id} />}
  </>;
}

const decisions = { ALLOW: 'Meets the mandate', BLOCK: 'Blocked', REVIEW: 'More evidence needed' };
function presentCandidate(candidate: Candidate, proposal?: Proposal | null): PresentedOffer {
  const { observation, display, product_id, decision, reasons } = candidate;
  const variant = display?.variant_id ?? proposal?.items.find(item => item.sku === product_id)?.variant ?? '';
  const controlled = observation.source === 'curated' && product_id.startsWith('demo-');
  const availability = observation.availability?.toLowerCase().replaceAll(' ', '_');
  const category = observation.category_hint;
  return {
    product_id, variant_id: variant, offer_id: candidate.evaluation_id ?? product_id + ':' + variant,
    title: observation.title, brand: display?.brand ?? null,
    category: ['mouse','keyboard','headset','monitor','webcam'].includes(category ?? '') ? category as PresentedOffer['category'] : null,
    image_url: observation.image_url, specifications: display?.specifications ?? null,
    product_url: observation.handoff_url || observation.url,
    retailer: { id: observation.domain, domain: observation.domain },
    seller: { id: null, name: observation.seller, verified: trustStatus(candidate) ?? null },
    price_cents: observation.price_cents, currency: observation.currency,
    availability: availability === 'in_stock' || availability === 'out_of_stock' ? availability : 'unknown',
    rating: display?.rating ?? null, shipping_estimates: display?.shipping_estimates ?? [],
    condition: [], retrieved_at: observation.captured_at, observed_at: observation.captured_at,
    outcome: decision === 'ALLOW' ? 'MATCH' : 'NEEDS_EVIDENCE',
    reasons: reasons.map(reason => ({ code: reason.code, message: reason.message, field: null })),
    evidence_limitations: [],
    policy: { label: decisions[decision] + ' · ' + verification(candidate), controlled, messages: reasons.map(reason => reason.message) },
  };
}

export function Review({ task, run, back, edit }: { task: Mandate; run: RunResult; back: () => void; edit: () => void }) {
  const p = run.proposal;
  const line = p?.items[0];
  const chosen = run.candidates.find(c => c.product_id === line?.sku);
  const eligible = p && p.source === 'protected' && p.status === 'ALLOWED' && p.checkout_mode === 'gateway'
    && p.mandate_id === task.mandate_id && p.mandate_version === task.version && p.items.length === 1
    && chosen?.decision === 'ALLOW' && trustStatus(chosen) && Date.parse(task.expires_at) > Date.now() && !!line?.variant && p.currency === 'USD'
    && chosen.observation.price_cents === line.unit_price_cents && p.total_cents === line.quantity * line.unit_price_cents;
  const presentation = run.candidates.map(candidate => presentCandidate(candidate, p));
  const matches = presentation.filter((_, i) => run.candidates[i].decision === 'ALLOW');
  const preferred = chosen?.decision === 'ALLOW' ? presentation[run.candidates.indexOf(chosen)] : null;
  if (preferred) preferred.ranking = { score: 0, components: { rating: null, affordability: null, popularity: null, preference: null, delivery: null },
    summary: 'Selected by the protected evaluation.', reasons: chosen?.reasons.map(reason => reason.message) ?? [], tradeoffs: [] };
  const data = {
    context: { query: task.item_query ?? '', category: null, market: { country: 'US' as const, currency: 'USD' as const },
      item_price: null, attributes: { connectivity: [], keyboard_type: null }, exclude: [] },
    matches, needs_evidence: presentation.filter((_, i) => run.candidates[i].decision === 'REVIEW'),
    blocked: presentation.filter((_, i) => run.candidates[i].decision === 'BLOCK'),
    recommended_offer_id: preferred?.offer_id, warnings: [],
  };
  return <section className="workspace container shop mandate-results">
    <button onClick={back}>← Back to mandates</button>
    <div className="heading"><h1>{task.item_query || 'Mandate results'}</h1><Button variant="outline" onClick={edit}>Edit mandate</Button></div>
    <p>Budget {money(task.max_total_cents)} {task.currency} · {task.item_category ?? 'Any category'} · Approval required</p>
    <details className="mandate-details"><summary>View mandate details</summary><Limits task={task} /></details>
    {p && chosen && <Button variant="outline" onClick={() => {
      document.getElementById('protected-proposal')?.focus();
    }}>Review protected proposal</Button>}
    <Results data={data} draft={data.context.query} />
    <section id="protected-proposal" tabIndex={-1} className="mandate-proposal" aria-label="Protected proposal">
        {p && line && chosen ? <>
          <h2>{chosen.observation.title}</h2>
          {(p.sandbox_only || p.merchant_id === 'demo:store') && <strong>Controlled demonstration · Sandbox only</strong>}
          <p>{chosen.observation.seller || p.merchant_id} · {verification(chosen)}</p>
          <dl className="facts">
            <div><dt>Variant</dt><dd>{line.variant || 'Unavailable'}</dd></div>
            <div><dt>Item price</dt><dd>{line.quantity} × {money(line.unit_price_cents)}</dd></div>
            <div><dt>Shipping and tax</dt><dd>{confirmed(p) ? '$0.00 shipping · $0.00 tax' : 'Unavailable'}</dd></div>
            <div><dt>{confirmed(p) ? 'Confirmed total' : 'Proposal subtotal'}</dt><dd><strong>{money(p.total_cents)} {p.currency}</strong></dd></div>
          </dl>
          <h3>{decisions[chosen.decision]}</h3>
          {chosen.reasons.map((r,i) => <p key={i}>{r.message}</p>)}
          {eligible && <p>{chosen.product_id.startsWith('demo-')
            ? 'Protected mandate checks passed against the controlled demonstration registry. This does not establish independent real-world merchant verification.'
            : 'Protected mandate checks passed against the available website and seller evidence.'}</p>}
          {eligible ? <Approval proposal={p} /> : <p>Approval unavailable. Check the mandate and product details again.</p>}
          {(!eligible || !confirmed(p)) && <Button disabled>Payment unavailable</Button>}
        </> : <p>No protected proposal available. Review the listings or adjust your mandate.</p>}
    </section>
  </section>;
}
