import { useEffect, useRef, useState } from 'react';
import { ArrowUpLeft, Headphones, Keyboard, Mouse, Search, X } from 'lucide-react';
import { ApiError, discoverProducts, discoverDemoProducts } from '../api/client';
import type { DiscoveryResponse } from '../types';
import type { PresentedOffer } from '../components/ShoppingResults';
import { Results } from '../components/ShoppingResults';
import './shop.css';

const suggestions = [
  ['Wireless mouse under $20', Mouse],
  ['Mechanical keyboard under $50', Keyboard],
  ['USB headset under $30', Headphones],
] as const;
type Mode = 'shopify' | 'demo' | 'unavailable';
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
  let message = 'Shopify discovery is temporarily unavailable. Your search was not replaced with demonstration products.';
  if (expired) message = 'Your session may have expired. Reload to check your sign-in.';
  else if (status === 429) message = 'Shopify is limiting searches. Please wait before trying again.';
  else if (status === 503 && payload?.provider?.status === 'disabled') message = 'Shopify discovery is disabled.';
  else if (status === 400 && error instanceof ApiError) message = error.message;
  else if (!status) message = 'Couldn’t connect to Shopify discovery. Check your connection and try again.';
  return { kind: 'error', expired, message };
}

export function Shop({ ensureGuest, restartGuest }: { ensureGuest?: () => Promise<unknown>; restartGuest?: () => Promise<unknown> }) {
  const [mode, setMode] = useState<Mode | null>(null);
  const [shopifyEnabled, setShopifyEnabled] = useState(false);
  const [demoEnabled, setDemoEnabled] = useState(false);
  const [query, setQuery] = useState('');
  const [state, setState] = useState<SearchState>({ kind: 'idle' });
  const [defaultCatalogue, setDefaultCatalogue] = useState(false);
  const current = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const idle = state.kind === 'idle';
  useEffect(() => () => current.current?.abort(), []);

  function reset() {
    current.current?.abort();
    setQuery('');
    if (mode === 'demo') {
      void loadDemoCatalogue();
    } else { setState({ kind: 'idle' }); setDefaultCatalogue(false); }
    input.current?.focus();
  }

  async function search(value: string, controlled = mode === 'demo') {
    const term = value.trim();
    if (!term) return reset();
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setQuery(term);
    setDefaultCatalogue(false);
    setState({ kind: 'loading' });
    try {
      if (!controlled) await ensureGuest?.();
      if (controller.signal.aborted) return;
      const data = await (controlled ? discoverDemoProducts : discoverProducts)({ query: term }, controller.signal);
      if (!controller.signal.aborted) setState({ kind: 'results', data });
    } catch (error) {
      if (!controller.signal.aborted) setState(failure(error));
    }
  }

  async function loadDemoCatalogue() {
    current.current?.abort();
    const controller = new AbortController(); current.current = controller;
    setQuery(''); setDefaultCatalogue(true); setState({ kind: 'loading' });
    try {
      const data = await discoverDemoProducts({ query: 'products' }, controller.signal);
      if (!controller.signal.aborted) setState({ kind: 'results', data });
    } catch (error) { if (!controller.signal.aborted) setState(failure(error)); }
  }

  useEffect(() => {
    let ignore = false;
    const controller = new AbortController();
    fetch('/api/status', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw Error('status');
        return response.json();
      }).then(status => {
        if (ignore) return;
        const shopify = status?.discovery?.shopify_enabled === true;
        const demo = status?.discovery?.demo_listings === true;
        setShopifyEnabled(shopify); setDemoEnabled(demo);
        const initial: Mode = shopify ? 'shopify' : demo ? 'demo' : 'unavailable';
        setMode(initial);
        if (initial === 'demo') void loadDemoCatalogue();
      }).catch(() => {
        if (!ignore) { setMode('unavailable'); setState({ kind: 'error', message: 'Catalogue availability could not be checked. Reload to try again.', expired: false }); }
      });
    return () => { ignore = true; controller.abort(); current.current?.abort(); };
  // Initial catalogue selection is resolved once from public server capabilities.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
    if (unsupported.length) params.set('unsupported', [...new Set(unsupported)].join('; '));
    location.hash = '#/console?' + params.toString();
  }

  return <div className={idle ? 'container shop shop-start' : 'container shop'}>
    <div className="shop-search">
      <div className="actions" aria-label="Catalogue options">
        {shopifyEnabled && <button type="button" aria-pressed={mode === 'shopify'} onClick={() => { setMode('shopify'); setDefaultCatalogue(false); query ? void search(query, false) : setState({ kind: 'idle' }); }}>Search Shopify</button>}
        {demoEnabled && <button type="button" aria-pressed={mode === 'demo'} onClick={() => { setMode('demo'); query ? void search(query, true) : void loadDemoCatalogue(); }}>Explore demonstration catalogue</button>}
      </div>
      {mode === 'demo' && <p className="shop-demo-disclosure">Controlled demonstration catalogue · Products are synthetic. No real goods are offered or shipped.</p>}
      {mode === 'unavailable' && <p role="status" className="shop-warning">Shopping discovery is unavailable because no catalogue is enabled.</p>}
      <h1 className={idle ? undefined : 'visually-hidden'}>What are you looking for?</h1>
      {idle && <p className="shop-intro">Compare products across stores and find options that meet your requirements.</p>}
      <form role="search" onSubmit={event => { event.preventDefault(); void search(query); }}>
        <Search size={23} aria-hidden="true" />
        <input ref={input} aria-label="Search products" placeholder="Search products, prices, specs" maxLength={300}
          value={query} onChange={event => setQuery(event.target.value)} required />
        {!!query && <button type="button" aria-label="Clear search" onClick={reset}><X size={18} /></button>}
        <button type="submit" disabled={mode === 'unavailable' || mode === null}>Search</button>
      </form>
      {idle && <section className="suggestions">
        <h2>Suggested searches</h2>
        {suggestions.map(([term, Icon]) => <button type="button" key={term} disabled={mode === 'unavailable' || mode === null} onClick={() => void search(term)}>
          <Icon size={20} aria-hidden="true" />{term}<ArrowUpLeft size={18} aria-hidden="true" />
        </button>)}
      </section>}
    </div>
    <div role="status" className="shop-status">
      {mode === null && 'Checking catalogue availability…'}
      {state.kind === 'loading' && (mode === 'demo' ? 'Loading demonstration catalogue…' : 'Searching Shopify…')}
      {state.kind === 'results' && <span className="visually-hidden">{defaultCatalogue ? 'Demonstration catalogue loaded.' : `${state.data.matches.length} matches, ${state.data.needs_evidence.length} need more information.`}</span>}
    </div>
    {state.kind === 'error' && <div role="alert" className="shop-error">
      {state.message}
      {mode !== 'demo' && demoEnabled && !state.expired && <button type="button" onClick={() => { setMode('demo'); query ? void search(query, true) : void loadDemoCatalogue(); }}>Switch to demonstration catalogue</button>}
      {state.canRestart && restartGuest && <button type="button" onClick={() => {
        void restartGuest().then(() => search(query, false)).catch(error => setState(failure(error)));
      }}>Start a new guest workspace</button>}
      {state.expired && <button type="button" onClick={() => window.location.reload()}>Reload</button>}
    </div>}
    {state.kind === 'results' && <Results data={state.data} draft={query} defaultCatalogue={defaultCatalogue} createMandate={createMandate} />}
  </div>;
}
