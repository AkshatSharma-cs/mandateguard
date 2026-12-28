import { useEffect, useState } from 'react';
import { ArrowLeft, PenLine, ShieldCheck, ShieldX, CircleAlert } from 'lucide-react';
import { Heading, Facts, Tabs, Confirmation, type Fact } from '../components/Workspace';
import { Results, type PresentedOffer } from '../components/ShoppingResults';
import './shop.css';
import PayPalCheckout from '../components/PayPalCheckout';
import { api } from '../api/client';
import { Button } from '../components/ui';
import type { Candidate, Mandate, Proposal, PurchaseApproval, RunResult } from '../types';
import { Limits, money, when } from './MandateFields';

function trustStatus(candidate: Candidate) {
  const trust = candidate.checks?.filter((c) => c.code === 'TRUST_EVIDENCE' && c.source === 'deterministic');
  return trust?.length ? trust.every((c) => c.passed === true) : undefined;
}

function verification(candidate: Candidate) {
  const trusted = trustStatus(candidate);
  const controlled = candidate.observation.source === 'curated' && candidate.product_id.startsWith('demo-');
  if (controlled)
    return trusted === true
      ? 'Controlled demo registry verified · no independent merchant verification'
      : 'Controlled demo registry verification failed';
  return trusted == null
    ? 'Verification unavailable'
    : trusted
      ? 'Website and seller evidence verified for this evaluation'
      : 'Verification failed';
}

function confirmed(p: Proposal) {
  return (
    p.sandbox_only &&
    p.merchant_id === 'demo:store' &&
    p.payable_charges_known &&
    p.payable_total_cents === p.total_cents &&
    p.shipping_cents === 0 &&
    p.tax_cents === 0
  );
}

function Approval({ proposal, productTitle, variantLabel, dismiss }: {
  proposal: Proposal; productTitle: string; variantLabel?: string; dismiss: () => void;
}) {
  const [confirming, ask] = useState(false);
  const [records, setRecords] = useState<PurchaseApproval[]>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const active = records?.find((r) => r.status === 'ACTIVE');
  async function refresh() {
    setBusy(true);
    fail('');
    try {
      setRecords((await api.listApprovals(proposal.proposal_id)).approvals);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Unable to check approval.');
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, [proposal.proposal_id]);
  async function change() {
    setBusy(true);
    try {
      const { approval } = active
        ? await api.revokeApproval(active.approval_id)
        : await api.createApproval(proposal.proposal_id);
      setRecords([approval, ...(records ?? []).filter((a) => a.approval_id !== approval.approval_id)]);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Unable to update approval.');
    } finally {
      setBusy(false);
    }
  }
  if (error)
    return (
      <p role="alert">
        {error} <button onClick={refresh}>Refresh status</button>
      </p>
    );
  if (busy || !records) return <p role="status">Checking approval…</p>;
  if (records.some((r) => ['CONSUMED', 'CONSUMING'].includes(r.status)))
    return confirmed(proposal) ? (
      <PayPalCheckout id={proposal.proposal_id} />
    ) : (
      <p>Approval already used or in progress. Check Activity.</p>
    );
  return (
    <>
      <p role="status">
        {active
          ? 'Approved' + (active.expires_at ? ' until ' + when(active.expires_at) : '')
          : records.length
            ? 'Previous approval ' + records[0].status.toLowerCase() + '.'
            : 'Approval applies only to this proposal. No payment will be taken.'}
      </p>
      {confirming && (
        <Confirmation
          title={active ? 'Revoke approval' : 'Approve proposal'}
          close={() => ask(false)}
          accept={() => {
            ask(false);
            void change();
          }}
        >
          {active
            ? 'Prevent further use of this approval?'
            : 'Approve ' +
              proposal.items[0].quantity +
              ' × ' +
              productTitle +
              (variantLabel ? ' (' + variantLabel + ')' : '') +
              ' for ' +
              money(proposal.total_cents) +
              (confirmed(proposal) ? ' USD total?' : ' USD subtotal? Shipping and tax are unconfirmed.') +
              ' Payment requires a separate step.'}
        </Confirmation>
      )}
      <Button onClick={() => ask(true)} variant={active ? 'outline' : 'primary'}>
        {active ? 'Revoke approval' : 'Approve proposal'}
      </Button>
      {!active && (
        <button className="mbtn" onClick={dismiss}>
          Decline and return to listings
        </button>
      )}
      {confirmed(proposal) && <PayPalCheckout id={proposal.proposal_id} approval={active?.approval_id} />}
    </>
  );
}

const decisions = { ALLOW: 'Meets the mandate', BLOCK: 'Blocked', REVIEW: 'More evidence needed' };
function presentCandidate(candidate: Candidate, proposal?: Proposal | null): PresentedOffer {
  const { observation, display, product_id, decision, reasons } = candidate;
  const variant = display?.variant_id ?? proposal?.items.find((item) => item.sku === product_id)?.variant ?? '';
  const controlled = observation.source === 'curated' && product_id.startsWith('demo-');
  const availability = observation.availability?.toLowerCase().replaceAll(' ', '_');
  const category = observation.category_hint;
  return {
    product_id,
    variant_id: controlled ? variant : '',
    offer_id: candidate.evaluation_id ?? product_id + ':' + variant,
    title: observation.title,
    brand: display?.brand ?? null,
    category: ['mouse', 'keyboard', 'headset', 'monitor', 'webcam'].includes(category ?? '')
      ? (category as PresentedOffer['category'])
      : null,
    image_url: observation.image_url,
    specifications: display?.specifications ?? null,
    product_url: observation.handoff_url || observation.url,
    retailer: { id: observation.domain, domain: observation.domain },
    seller: { id: null, name: observation.seller, verified: trustStatus(candidate) ?? null },
    price_cents: observation.price_cents,
    currency: observation.currency,
    availability: availability === 'in_stock' || availability === 'out_of_stock' ? availability : 'unknown',
    rating: display?.rating ?? null,
    shipping_estimates: display?.shipping_estimates ?? [],
    condition: [],
    retrieved_at: observation.captured_at,
    observed_at: observation.captured_at,
    outcome: decision === 'ALLOW' ? 'MATCH' : 'NEEDS_EVIDENCE',
    reasons: reasons.map((reason) => ({ code: reason.code, message: reason.message, field: null })),
    evidence_limitations: [],
    policy: {
      label: decisions[decision] + ' · ' + verification(candidate),
      controlled,
      messages: reasons.map((reason) => reason.message),
    },
  };
}

export function Review({
  task,
  run,
  back,
  edit,
}: {
  task: Mandate;
  run: RunResult;
  back: () => void;
  edit: () => void;
}) {
  const [filter, setFilter] = useState('All products');
  const [selected, select] = useState<Candidate>();
  const p = run.proposal;
  const line = p?.items[0];
  const chosen = run.candidates.find((c) => c.product_id === line?.sku);
  const eligible =
    p &&
    p.source === 'protected' &&
    p.status === 'ALLOWED' &&
    p.checkout_mode === 'gateway' &&
    p.mandate_id === task.mandate_id &&
    p.mandate_version === task.version &&
    p.items.length === 1 &&
    chosen?.decision === 'ALLOW' &&
    trustStatus(chosen) &&
    Date.parse(task.expires_at) > Date.now() &&
    !!line?.variant &&
    p.currency === 'USD' &&
    chosen.observation.price_cents === line.unit_price_cents &&
    p.total_cents === line.quantity * line.unit_price_cents;
  const presentation = run.candidates.map((candidate) => presentCandidate(candidate, p));
  function decisionFor(item: PresentedOffer) {
    const candidate = run.candidates[presentation.indexOf(item)];
    return {
      label: candidate === chosen ? 'Review proposal' : 'View decision',
      show: () => {
        select(candidate);
        window.scrollTo(0, 0);
      },
    };
  }
  const matches = presentation.filter((_, i) => run.candidates[i].decision === 'ALLOW');
  const preferred = chosen?.decision === 'ALLOW' ? presentation[run.candidates.indexOf(chosen)] : null;
  if (preferred)
    preferred.ranking = {
      score: 0,
      components: { rating: null, affordability: null, popularity: null, preference: null, delivery: null },
      summary: 'Selected by the protected evaluation.',
      reasons: chosen?.reasons.map((reason) => reason.message) ?? [],
      tradeoffs: [],
    };
  const data = {
    context: {
      query: task.item_query ?? '',
      category: null,
      market: { country: 'US' as const, currency: 'USD' as const },
      item_price: null,
      attributes: { connectivity: [], keyboard_type: null },
      exclude: [],
    },
    matches,
    needs_evidence: presentation.filter((_, i) => run.candidates[i].decision === 'REVIEW'),
    blocked: presentation.filter((_, i) => run.candidates[i].decision === 'BLOCK'),
    recommended_offer_id: preferred?.offer_id,
    warnings: [],
  };

  if (selected) {
    const proposal = selected === chosen ? p : undefined;
    const canApprove = !!proposal && eligible;
    const observation = selected.observation;
    const Icon = canApprove ? ShieldCheck : selected.decision === 'BLOCK' ? ShieldX : CircleAlert;
    const dismiss = () => {
      select(undefined);
      window.scrollTo(0, 0);
    };
    const demo = selected.product_id.startsWith('demo-') && observation.source === 'curated';
    const photo = demo
      ? import.meta.env.BASE_URL + 'demo-products/' + selected.product_id.slice(5) + '.svg'
      : observation.image_url;
    const rows: Fact[] = [
      ['Mandate', task.item_query || task.item_category],
      ['Website', observation.domain || 'Unavailable'],
      ['Seller', observation.seller || 'Unavailable'],
      ['Verification', verification(selected)],
    ];
    if (demo) rows.push(['Variant', line?.variant || selected.display?.variant_id || 'Unavailable']);
    if (proposal && line) {
      rows.push(
        ['Item price', line.quantity + ' × ' + money(line.unit_price_cents)],
        ['Shipping and tax', confirmed(proposal) ? '$0.00 shipping · $0.00 tax' : 'Unavailable'],
        [
          confirmed(proposal) ? 'Confirmed total' : 'Proposal subtotal',
          money(proposal.total_cents) + ' ' + proposal.currency,
        ],
      );
    }
    return (
      <div className="stack">
        <button className="mbtn back" onClick={dismiss}>
          <ArrowLeft />
          Product checks
        </button>
        <Heading
          title={proposal ? 'Review proposal' : 'Product decision'}
          description={
            demo || proposal?.sandbox_only || proposal?.merchant_id === 'demo:store'
              ? 'Controlled demonstration · Sandbox only. No real money or goods change hands.'
              : 'Check the seller, variant and charges before approving.'
          }
        />
        <div className="duo decision">
          <section className="stack">
            <div className="product">
              {photo && <img src={photo} alt="" referrerPolicy="no-referrer" />}
              <div>
                <h2>{observation.title}</h2>
                <p>{observation.seller}</p>
              </div>
              <b>
                {observation.price_cents == null
                  ? 'Price unavailable'
                  : money(observation.price_cents) + ' ' + (observation.currency ?? proposal?.currency ?? '')}
              </b>
            </div>
            <h3>Evidence & rules</h3>
            <Facts rows={rows} />
            <details>
              <summary>Mandate limits</summary>
              <Limits task={task} />
            </details>
            <details>
              <summary>Product provenance</summary>
              <p>
                {observation.source} · {observation.captured_at && when(observation.captured_at)}
              </p>
              <ul className="checks-list">
                {selected.checks?.map((c, i) => (
                  <li key={i}>
                    {c.code.replaceAll('_', ' ').toLowerCase()} · {c.source} · {c.passed ? 'Passed' : 'Failed'}
                  </li>
                ))}
              </ul>
            </details>
          </section>
          <aside className="panel stack">
            <Icon />
            <h2>
              {selected.decision === 'ALLOW' && !canApprove
                ? 'Approval unavailable'
                : decisions[selected.decision]}
            </h2>
            {selected.reasons.map((reason, i) => (
              <p key={i}>{reason.message}</p>
            ))}
            {canApprove && proposal ? (
              <>
                <p>
                  {demo
                    ? 'Protected checks passed against the controlled registry. This does not verify a real-world merchant.'
                    : 'Protected checks passed against the available website and seller evidence.'}
                </p>
                <div className="approval-summary">
                  <strong>{observation.title}</strong>
                  <p>
                    Qty {line.quantity}{demo && line.variant ? ' · ' + line.variant : ''} · {money(proposal.total_cents)} USD{' '}
                    {confirmed(proposal) ? 'total' : 'subtotal'}
                  </p>
                </div>
                <Approval key={proposal.proposal_id} proposal={proposal} productTitle={observation.title}
                  variantLabel={demo ? line.variant : undefined} dismiss={dismiss} />
              </>
            ) : (
              <>
                <p>
                  {Date.parse(task.expires_at) <= Date.now()
                    ? 'This mandate expired. Review the limits before checking again.'
                    : !trustStatus(selected)
                      ? 'Seller verification is missing or failed. Approval is unavailable.'
                      : proposal &&
                          (proposal.mandate_version !== task.version ||
                            line?.unit_price_cents !== observation.price_cents)
                        ? 'Terms changed. Check products again.'
                        : 'No eligible protected proposal for this listing.'}
                </p>
                <button className="mbtn" onClick={dismiss}>
                  Check alternatives
                </button>
              </>
            )}
            {(!canApprove || !proposal || !confirmed(proposal)) && <Button disabled>Payment unavailable</Button>}
          </aside>
        </div>
      </div>
    );
  }
  const filtered = {
    ...data,
    matches: ['All products', 'Matches'].includes(filter) ? matches : [],
    blocked: ['All products', 'Blocked'].includes(filter) ? data.blocked : [],
    needs_evidence: ['All products', 'Needs evidence'].includes(filter) ? data.needs_evidence : [],
  };
  return (
    <section className="stack">
      <button className="mbtn back" onClick={back}>
        <ArrowLeft />
        Back to mandates
      </button>
      <Heading
        title={task.item_query || 'Mandate results'}
        description="Finding a match does not authorize payment."
      >
        <Button variant="outline" onClick={edit}>
          <PenLine />
          Edit mandate
        </Button>
      </Heading>
      <details>
        <summary>View mandate details</summary>
        <Limits task={task} />
      </details>
      <Tabs
        options={['All products', 'Matches', 'Blocked', 'Needs evidence']}
        value={filter}
        onChange={setFilter}
      />
      {!p && <p>No protected proposal available. Review the listings or adjust your mandate.</p>}
      <div
        className={
          'shop evaluated mandate-results' + (filter === 'Blocked' || filter === 'Needs evidence' ? ' subset' : '')
        }
      >
        {filtered.matches.length + filtered.blocked.length + filtered.needs_evidence.length ? (
          <Results decisionFor={decisionFor} key={filter} data={filtered} draft={data.context.query} />
        ) : (
          <p>No products in this group.</p>
        )}
      </div>
    </section>
  );
}
