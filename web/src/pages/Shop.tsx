import { useEffect, useRef, useState } from 'react';
import { ArrowUpLeft, Headphones, Keyboard, Mouse, Search, X } from 'lucide-react';
import { ApiError, discoverProducts } from '../api/client';
import type { DiscoveryResponse } from '../types';
import type { PresentedOffer } from '../components/ShoppingResults';
import { Results } from '../components/ShoppingResults';
import './shop.css';
import { marketplaceSearches } from '../lib/marketplaces';

const suggestions = [
  ['Wireless mouse under $20', Mouse],
  ['Mechanical keyboard under $50', Keyboard],
  ['USB-C headphones under $30', Headphones],
] as const;
type SearchState =
  | { kind: 'idle' | 'loading' }
  | { kind: 'error'; message: string; expired: boolean; canRestart?: boolean }
  | { kind: 'results'; data: DiscoveryResponse };


function failure(error: unknown): SearchState {
  const status = error instanceof ApiError ? error.status : 0;
  const payload = error instanceof ApiError ? error.payload as Partial<DiscoveryResponse> | undefined : undefined;
  if (error instanceof ApiError && ['SESSION_EXPIRED', 'PAYMENT_PENDING'].includes(error.code)) {
    return { kind: 'error', message: error.message, expired: false, canRestart: error.code === 'SESSION_EXPIRED' };
  }
  const expired = status === 401 || status === 403;
  let message = 'Product discovery is temporarily unavailable. Please retry your search.';
  if (expired) message = 'Your session may have expired. Reload to check your sign-in.';
  else if (status === 429) message = 'Discovery providers are limiting searches. Please wait before trying again.';
  else if (status === 503 && payload?.warnings?.some(warning => warning.code === 'DISCOVERY_CREDIT_LIMIT')) message = 'Retailer search has reached its usage limit. Try again later.';
  else if (status === 503 && payload?.provider?.status === 'disabled') message = 'Product discovery is disabled.';
  else if (status === 400 && error instanceof ApiError) message = error.message;
  else if (!status) message = 'Couldn’t connect to Product discovery. Check your connection and try again.';
  return { kind: 'error', expired, message };
}

export function Shop({ ensureGuest, restartGuest }: { ensureGuest?: () => Promise<unknown>; restartGuest?: () => Promise<unknown> }) {
  const [query, setQuery] = useState('');
  const [appliedRetailers, setAppliedRetailers] = useState<string[]>([]);
  const [retailerDraft, setRetailerDraft] = useState<string[]>([]);
  const [state, setState] = useState<SearchState>({ kind: 'idle' });
  const current = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const idle = state.kind === 'idle';
  useEffect(() => () => current.current?.abort(), []);

  function reset() {
    current.current?.abort();
    setQuery('');
    setAppliedRetailers([]);
    setRetailerDraft([]);
    setState({ kind: 'idle' });
    input.current?.focus();
  }

  async function search(value: string, retailers = appliedRetailers) {
    const term = value.trim();
    if (!term) return reset();
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setQuery(term);
    setAppliedRetailers(retailers);
    setRetailerDraft(retailers);
    setState({ kind: 'loading' });
    try {
      await ensureGuest?.();
      if (controller.signal.aborted) return;
      const data = await discoverProducts({ query: term, ...(retailers.length ? { retailers } : {}) }, controller.signal);
      if (!controller.signal.aborted) setState({ kind: 'results', data });
    } catch (error) {
      if (!controller.signal.aborted) setState(failure(error));
    }
  }

  function createMandate(item: PresentedOffer) {
    const params = new URLSearchParams({ new: '1', category: item.category ?? '', query: item.title.replace(/^Demo · /, '') });
    const rules = state.kind === 'results' ? state.data.intent?.required ?? [] : [];
    const ceilings = rules.filter(rule => ['item_price', 'item_plus_shipping', 'payable_total'].includes(rule.field)
      && ['LT', 'LTE'].includes(rule.operator) && rule.unit === 'USD_CENTS' && typeof rule.value === 'number');
    const ceiling = ceilings.reduce<typeof ceilings[number] | undefined>((best, rule) => !best || rule.value < best.value
      || (rule.value === best.value && rule.operator === 'LT' && best.operator === 'LTE') ? rule : best, undefined);
    if (ceiling && typeof ceiling.value === 'number') {
      params.set('budget', (ceiling.value / 100).toFixed(2)); params.set('comparator', ceiling.operator);
      params.set('scope', ceilings.some(rule => rule.field !== 'item_price') ? 'total' : 'item');
    }
    const isRepresentable = (rule: NonNullable<DiscoveryResponse['intent']>['required'][number]) => rule.field === 'category'
      || (['item_price', 'item_plus_shipping', 'payable_total'].includes(rule.field) && ['LT', 'LTE'].includes(rule.operator) && rule.unit === 'USD_CENTS');
    const unsupported = state.kind === 'results' ? [
      ...(state.data.intent?.required ?? []).filter(rule => !isRepresentable(rule)),
      ...(state.data.intent?.preferred ?? []), ...(state.data.intent?.excluded ?? []),
    ].map(rule => rule.sourceText || `${rule.field} ${String(rule.value)}`) : [];
    if (appliedRetailers.length) unsupported.push('Retailer preference: ' + appliedRetailers.join(', '));
    if (unsupported.length) params.set('unsupported', [...new Set(unsupported)].join('; '));
    location.hash = '#/console?' + params.toString();
  }

  return <div className={idle ? 'container shop shop-start' : 'container shop'}>
    <div className="shop-search">
      <h1 className={idle ? undefined : 'visually-hidden'}>What are you looking for?</h1>
      {idle && <p className="shop-intro">Compare products across stores and find options that meet your requirements.</p>}
      <form role="search" onSubmit={event => { event.preventDefault(); void search(query); }}>
        <Search size={23} aria-hidden="true" />
        <input ref={input} aria-label="Search products" placeholder="Search products, prices, specs" maxLength={300}
          value={query} onChange={event => setQuery(event.target.value)} required />
        {!!query && <button type="button" aria-label="Clear search" onClick={reset}><X size={18} /></button>}
        <button type="submit">Search</button>
      </form>
      {idle && <section className="suggestions">
        <h2>Suggested searches</h2>
        {suggestions.map(([term, Icon]) => <button type="button" key={term} onClick={() => void search(term)}>
          <Icon size={20} aria-hidden="true" />{term}<ArrowUpLeft size={18} aria-hidden="true" />
        </button>)}
      </section>}
    </div>
    <div role="status" className="shop-status">
      {state.kind === 'loading' && 'Searching products…'}
      {state.kind === 'results' && <span className="visually-hidden">{`${state.data.matches.length} matches, ${state.data.needs_evidence.length} need more information.`}</span>}
    </div>
    {state.kind === 'error' && <div role="alert" className="shop-error">
      {state.message}
      <button type="button" onClick={() => void search(query)}>Retry search</button>
      {state.canRestart && restartGuest && <button type="button" onClick={() => {
        void restartGuest().then(() => search(query)).catch(error => setState(failure(error)));
      }}>Start a new guest workspace</button>}
      {state.expired && <button type="button" onClick={() => window.location.reload()}>Reload</button>}
    </div>}
    {query.trim() && !appliedRetailers.length && <p className="shop-warning"><a href={marketplaceSearches(query)[0].href} target="_blank" rel="noopener noreferrer">Search Amazon externally</a> · Opens Amazon search; these are not API results.</p>}
    {state.kind === 'results' && !!state.data.retailers?.available.length && <details className="shop-retailer-filter">
      <summary>Retailers{appliedRetailers.length ? ' (' + appliedRetailers.length + ' selected)' : ' (unrestricted)'}</summary>
      <fieldset>
        <legend>Limit your search to selected websites</legend>
        <div className="shop-retailer-options">{state.data.retailers.available.map(domain => <label key={domain}>
          <input type="checkbox" checked={retailerDraft.includes(domain)} onChange={event => {
            setRetailerDraft(event.target.checked ? [...retailerDraft, domain] : retailerDraft.filter(value => value !== domain));
          }} />{domain}
        </label>)}</div>
        <div className="actions">
          <button className="button button-primary button-sm" type="button"
            disabled={[...retailerDraft].sort().join(',') === [...appliedRetailers].sort().join(',')}
            onClick={() => void search(state.data.context.query, retailerDraft)}>Apply retailers</button>
          <button className="button button-outline button-sm" type="button"
            disabled={!retailerDraft.length && !appliedRetailers.length}
            onClick={() => { setRetailerDraft([]); if (appliedRetailers.length) void search(state.data.context.query, []); }}>Clear retailers</button>
        </div>
      </fieldset>
    </details>}
    {state.kind === 'results' && <Results data={state.data} draft={query} createMandate={createMandate} />}
  </div>;
}
