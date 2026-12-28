import { useEffect, useState } from 'react';
import {
  ChevronDown,
  Search,
  RotateCcw,
  CheckCircle2,
  ClipboardList,
  Clock3,
  Info,
  ShieldAlert,
} from 'lucide-react';
import { api } from '../api/client';
import type { AuditEvent, AuditResult, PurchaseApproval } from '../types';
import { money, when } from './MandateFields';
import { Button } from '../components/ui';
import { Confirmation, Heading, Status } from '../components/Workspace';

const groups = {
  'All events': /./,
  Mandates: /^(MANDATE|PROFILE)/,
  Decisions: /^(POLICY|VERIFICATION)/,
  Purchases: /^(PROPOSAL|APPROVAL|PAYMENT|CHECKOUT|ORDER|CAPTURE)/,
};
const readable = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase().replaceAll('_', ' ');
const titles: Record<string, string> = {
  APPROVAL_SNAPSHOT_CREATED: 'Purchase approval recorded',
  PAYMENT_CAPTURED: 'Capture recorded',
  PAYMENT_SANDBOX_COMPLETED: 'Payment completed',
  PAYMENT_SANDBOX_PENDING: 'Payment pending',
  PAYMENT_SANDBOX_FAILED: 'Payment declined',
  PAYMENT_SANDBOX_REFUNDED: 'Payment refunded',
  PAYMENT_SANDBOX_PARTIALLY_REFUNDED: 'Payment partially refunded',
  PAYMENT_SANDBOX_REVERSED: 'Payment reversed',
  PAYMENT_FINANCIAL_REVIEW: 'Payment needs review',
  PAYMENT_RECONCILIATION_REQUIRED: 'Payment needs reconciliation',
  PAYMENT_AUTHORIZATION_REJECTED: 'Checkout blocked',
  POLICY_DECISION: 'Product check',
  LISTING_SANITIZED: 'Listing screened',
  EXTRACTION_DONE: 'Product details read',
};
const names: Record<string, string> = {
  'demo-mouse': 'Wireless mouse',
  'demo-keyboard': 'Mechanical keyboard',
  'demo-headset': 'USB headset',
  'demo-monitor': '24-inch monitor',
  'demo-webcam': 'USB webcam',
};
const reasonList = (e: AuditEvent): { message?: string; code?: string }[] => {
  const reasons = e.payload?.decision?.reasons ?? e.payload?.reasons;
  return Array.isArray(reasons) ? reasons.map((r) => (typeof r === 'string' ? { code: r } : (r ?? {}))) : [];
};
function title(e: AuditEvent) {
  if (e.event_type === 'POLICY_DECISION') {
    const codes = reasonList(e)
      .map((r) => r.code)
      .join(' ');
    if (/OVER_BUDGET|PRICE_LIMIT|MAX_TOTAL|TOTAL_SPEND/.test(codes)) return 'Product exceeded your budget';
    if (/SELLER.*(MISSING|UNKNOWN|UNVERIFIED)|MISSING_SELLER/.test(codes))
      return 'Seller verification unavailable';
  }
  return titles[e.event_type] ?? readable(e.event_type);
}
function status(e: AuditEvent): [string, string] {
  const v = [
    e.event_type,
    e.payload?.status,
    e.payload?.outcome,
    e.payload?.decision?.decision ?? e.payload?.decision,
  ]
    .join(' ')
    .toUpperCase();
  if (/REVERS/.test(v)) return ['neutral', 'Reversed'];
  if (/REFUND/.test(v)) return ['neutral', v.includes('PARTIAL') ? 'Partially refunded' : 'Refunded'];
  if (/INVALIDATED/.test(v)) return ['neutral', 'Invalidated'];
  if (/APPROVAL_REQUIRED/.test(v)) return ['amber', 'Approval required'];
  if (/EXPIRED/.test(v)) return ['neutral', 'Expired'];
  if (/CANCEL|REVOK/.test(v)) return ['neutral', v.includes('REVOK') ? 'Revoked' : 'Cancelled'];
  if (/FAIL|REJECT|BLOCK|DENIED|DECLIN/.test(v))
    return ['red', v.includes('BLOCK') ? 'Blocked' : v.includes('DECLIN') ? 'Declined' : 'Failed'];
  if (/RECONCIL|REVIEW|PENDING|IN_PROGRESS|UNKNOWN/.test(v))
    return ['amber', v.includes('PENDING') ? 'Pending' : 'Needs review'];
  if (/CAPTURED|COMPLETED/.test(v)) return ['green', 'Completed'];
  if (/APPROV/.test(v)) return ['green', 'Approved'];
  if (/ALLOW/.test(v)) return ['green', 'Meets rules'];
  return ['blue', 'Information'];
}

function SavedApproval({ id }: { id: string }) {
  const [confirming, ask] = useState(false);
  const [record, setRecord] = useState<PurchaseApproval>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');
  async function load(revoke = false) {
    wait(true);
    fail('');
    try {
      const { approval } = revoke ? await api.revokeApproval(id) : await api.getApproval(id);
      setRecord(approval);
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Unable to load approval.');
    } finally {
      wait(false);
    }
  }
  const product = record?.snapshot.product;
  return (
    <div>
      {error && <p role="alert">{error}</p>}
      {record && (
        <>
          <strong>
            {product?.title || product?.sku} · {product?.variant || 'Variant unavailable'}
          </strong>
          <p>
            {product?.merchant_name || product?.merchant_id} · {record.snapshot.quantity}{' '}
            {record.snapshot.quantity === 1 ? 'item' : 'items'} · {money(record.snapshot.total_cents)}{' '}
            {record.snapshot.currency}
          </p>
          <p role="status">
            {readable(record.status)}
            {record.status === 'ACTIVE' && record.expires_at && ' until ' + when(record.expires_at)}
          </p>
        </>
      )}
      {record?.status === 'ACTIVE' ? (
        <button
          disabled={busy}
          onClick={() => {
            ask(true);
          }}
        >
          Revoke approval
        </button>
      ) : (
        !record && (
          <button disabled={busy} onClick={() => load()}>
            {busy ? 'Loading…' : 'View purchase approval'}
          </button>
        )
      )}
      {confirming && (
        <Confirmation
          title="Revoke approval"
          close={() => ask(false)}
          accept={() => {
            ask(false);
            void load(true);
          }}
        >
          Prevent further use of this purchase approval?
        </Confirmation>
      )}
    </div>
  );
}

function Event({ event }: { event: AuditEvent }) {
  const p = event.payload ?? {};
  const [tone, label] = status(event);
  const Icon =
    tone === 'green'
      ? CheckCircle2
      : tone === 'red'
        ? ShieldAlert
        : tone === 'amber'
          ? Clock3
          : groups.Mandates.test(event.event_type)
            ? ClipboardList
            : Info;
  const detail = [
    p.product_title || p.mandate_name || names[p.product_id],
    Number.isInteger(p.total_cents) && money(p.total_cents) + (p.currency === 'USD' ? ' USD' : ''),
    p.refunded_cents > 0 && money(p.refunded_cents) + ' refunded',
    p.simulated === true && 'Simulation',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <li>
      <details>
        <summary>
          <span className="tile">
            <Icon aria-hidden="true" />
          </span>
          <span>
            <strong>{title(event)}</strong>
            {detail && <small>{detail}</small>}
          </span>
          <Status
            label={label}
            tone={tone === 'green' ? 'good' : tone === 'red' ? 'bad' : tone === 'amber' ? 'wait' : ''}
          />
          <time dateTime={event.ts}>
            {new Date(event.ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
          </time>
          <ChevronDown />
        </summary>
        <div className="audit">
          {reasonList(event).map((r, i) => (
            <p key={i}>{r.message ?? (r.code && readable(r.code))}</p>
          ))}
          {event.event_type === 'APPROVAL_SNAPSHOT_CREATED' && typeof p.approval_id === 'string' && (
            <SavedApproval id={p.approval_id} />
          )}
          {event.mandate_id && groups.Mandates.test(event.event_type) && (
            <a href={'#/console?id=' + encodeURIComponent(event.mandate_id)}>View mandate</a>
          )}
          {event.proposal_id && /^(ORDER_CREATED|PAYMENT_|CAPTURE_ATTEMPT|CHECKOUT_)/.test(event.event_type) && (
            <a href={'#/payment?proposal=' + encodeURIComponent(event.proposal_id)}>View Sandbox payment</a>
          )}

          <p>Recorded at {when(event.ts)}</p>
          {typeof p.reason === 'string' && <p>{readable(p.reason)}</p>}
          <details>
            <summary>Technical audit record</summary>
            <pre>
              {JSON.stringify(
                {
                  id: event.id,
                  timestamp: event.ts,
                  type: event.event_type,
                  chain_version: event.chain_version,
                  sequence: event.chain_seq,
                  hash: event.hash,
                },
                null,
                2,
              )}
            </pre>
          </details>
        </div>
      </details>
    </li>
  );
}

function dayLabel(timestamp: string) {
  const date = new Date(timestamp),
    today = new Date(),
    yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString(undefined, { dateStyle: 'long' });
}

export default function Activity() {
  const [result, setResult] = useState<AuditResult>();
  const [filter, change] = useState<keyof typeof groups>('All events');
  const [search, find] = useState('');
  const [selectedStatus, setStatus] = useState('Any status');
  const [day, setDay] = useState('');
  const [error, fail] = useState('');
  const [version, reload] = useState(0);
  useEffect(() => {
    let ignore = false;
    setResult(undefined);
    fail('');
    api
      .getAudit()
      .then((data) => {
        if (!ignore) setResult(data);
      })
      .catch((err) => {
        if (!ignore) fail(err.message);
      });
    return () => {
      ignore = true;
    };
  }, [version]);
  const grouped = new Map<string, AuditEvent[]>();
  const statuses = new Set(result?.events.map((e) => status(e)[1]));
  for (const e of [...(result?.events ?? [])].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts) || b.id - a.id)) {
    if (!groups[filter].test(e.event_type) || (selectedStatus !== 'Any status' && status(e)[1] !== selectedStatus))
      continue;
    if (day && new Date(e.ts).toDateString() !== new Date(day + 'T12:00:00').toDateString()) continue;
    if (
      ![
        title(e),
        e.proposal_id,
        e.mandate_id,
        names[e.payload?.product_id],
        e.payload?.product_title,
        e.payload?.mandate_name,
      ]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase())
    )
      continue;
    const key = dayLabel(e.ts);
    const entries = grouped.get(key);
    if (entries) entries.push(e);
    else grouped.set(key, [e]);
  }
  return (
    <section className="feed stack">
      <Heading title="Activity" description="Review shopping decisions, approvals and payments.">
        <Button variant="outline" onClick={() => reload(version + 1)}>
          <RotateCcw />
          Refresh
        </Button>
      </Heading>
      <div className="filters">
        <label>
          <Search />
          <input
            type="search"
            aria-label="Find events"
            placeholder="Search activity"
            value={search}
            onChange={(e) => find(e.target.value)}
          />
        </label>
        <select
          aria-label="Event type"
          value={filter}
          onChange={(e) => change(e.target.value as keyof typeof groups)}
        >
          {Object.keys(groups).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <select aria-label="Status" value={selectedStatus} onChange={(e) => setStatus(e.target.value)}>
          <option>Any status</option>
          {[...statuses].map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <input aria-label="Date" type="date" value={day} onChange={(e) => setDay(e.target.value)} />
      </div>
      {result && !result.chain_ok && <p role="alert">The audit history could not be verified.</p>}
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <Button onClick={() => reload(version + 1)}>Try again</Button>
        </div>
      ) : !result ? (
        <p role="status">Loading activity…</p>
      ) : grouped.size ? (
        Array.from(grouped, ([date, events]) => (
          <section key={date}>
            <h3>{date}</h3>
            <ol>
              {events.map((event) => (
                <Event key={event.id} event={event} />
              ))}
            </ol>
          </section>
        ))
      ) : (
        <div className="empty" role="status">
          {result.events.length ? (
            <>
              <h2>No matching events</h2>
              <button
                className="mbtn"
                onClick={() => {
                  change('All events');
                  find('');
                  setStatus('Any status');
                  setDay('');
                }}
              >
                Clear filters
              </button>
            </>
          ) : (
            'No activity yet. Mandates and purchases will appear here.'
          )}
        </div>
      )}
    </section>
  );
}
