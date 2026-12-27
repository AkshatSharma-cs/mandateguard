import { useEffect, useRef, useState } from 'react';
import { ArrowUpLeft, Headphones, Keyboard, Mouse, Search, X } from 'lucide-react';
import { ApiError, discoverProducts, discoverDemoProducts } from '../api/client';
import type { DiscoveryResponse } from '../types';
import { Results } from '../components/ShoppingResults';
import './shop.css';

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
  let message = 'Product search is temporarily unavailable. Please try again later.';
  if (expired) message = 'Your session may have expired. Reload to check your sign-in.';
  else if (status === 429) message = 'Too many searches. Please wait before trying again.';
  else if (status === 503 && payload?.provider?.status === 'disabled') message = 'Product search is currently turned off.';
  else if (status === 400 && error instanceof ApiError) message = error.message;
  else if (!status) message = 'Couldn’t connect. Check your connection and search again.';
  return { kind: 'error', expired, message };
}

export function Shop({ ensureGuest, restartGuest }: { ensureGuest?: () => Promise<unknown>; restartGuest?: () => Promise<unknown> }) {
  const [demo, setDemo] = useState(false);
  const [query, setQuery] = useState('');
  const [state, setState] = useState<SearchState>({ kind: 'idle' });
  const current = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const idle = state.kind === 'idle';
  useEffect(() => () => current.current?.abort(), []);

  function reset() {
    current.current?.abort();
    setQuery('');
    setState({ kind: 'idle' });
    input.current?.focus();
  }

  async function search(value: string, controlled = demo) {
    setDemo(controlled);
    const term = value.trim();
    if (!term) return reset();
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setQuery(term);
    setState({ kind: 'loading' });
    input.current?.focus();
    try {
      if (!controlled) await ensureGuest?.();
      if (controller.signal.aborted) return;
      const data = await (controlled ? discoverDemoProducts : discoverProducts)({ query: term }, controller.signal);
      if (!controller.signal.aborted) setState({ kind: 'results', data });
    } catch (error) {
      if (!controller.signal.aborted) setState(failure(error));
    }
  }

  return <div className={idle ? 'container shop shop-start' : 'container shop'}>
    <div className="shop-search">
      <div className="actions">
        <button type="button" aria-pressed={demo} onClick={() => void search('products', true)}>Explore demonstration catalogue</button>
        {demo && <button type="button" onClick={() => { setDemo(false); reset(); }}>Search Shopify</button>}
      </div>
      {demo && <p>Controlled demonstration · Sandbox only</p>}
      <h1 className={idle ? undefined : 'visually-hidden'}>What are you looking for?</h1>
      {idle && <p className="shop-intro">Compare products across stores and find options that meet your requirements.</p>}
      <form role="search" onSubmit={event => { event.preventDefault(); void search(query); }}>
        <Search size={23} aria-hidden="true" />
        <input ref={input} aria-label="Search products" placeholder={suggestions[0][0]} maxLength={300}
          value={query} onChange={event => setQuery(event.target.value)} required />
        {(query || !idle) && <button type="button" aria-label="Clear search" onClick={reset}><X size={18} /></button>}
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
      {state.kind === 'loading' && (demo ? 'Searching demonstration inventory…' : 'Searching Shopify…')}
      {state.kind === 'results' && <span className="visually-hidden">{state.data.matches.length} matches, {state.data.needs_evidence.length} need more information.</span>}
    </div>
    {state.kind === 'error' && <div role="alert" className="shop-error">
      {state.message}
      {!demo && !state.expired && <button type="button" onClick={() => void search(query || 'products', true)}>Explore demonstration products</button>}
      {state.canRestart && restartGuest && <button type="button" onClick={() => {
        void restartGuest().then(() => search(query)).catch(error => setState(failure(error)));
      }}>Start a new guest workspace</button>}
      {state.expired && <button type="button" onClick={() => window.location.reload()}>Reload</button>}
    </div>}
    {demo && state.kind === 'results' && <p><a href="#/console">Create a mandate to evaluate and approve a demonstration purchase</a></p>}
    {state.kind === 'results' && <Results data={state.data} draft={query} />}
  </div>;
}
