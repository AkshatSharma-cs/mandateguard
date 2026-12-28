import { useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowUpRight, Star, Truck, X } from 'lucide-react';
import type { DiscoveryConstraint, DiscoveryOffer, DiscoveryResponse } from '../types';

export type PresentedOffer = Omit<DiscoveryOffer, 'seller' | 'price_cents' | 'currency' | 'discovery_only' | 'checkout_eligible'> & {
  seller: Omit<DiscoveryOffer['seller'], 'verified'> & { verified: boolean | null };
  price_cents: number | null;
  currency: string;
  policy?: { label: string; controlled: boolean; messages: string[] };
};
type PresentedResults = Pick<DiscoveryResponse, 'context' | 'intent' | 'warnings' | 'recommended_offer_id'> & {
  matches: PresentedOffer[]; needs_evidence: PresentedOffer[]; blocked?: PresentedOffer[];
};
const price = (cents: number | null, currency = 'USD') => cents == null ? 'Price unavailable'
  : new Intl.NumberFormat('en-US', { style: 'currency', currency: /^[A-Z]{3}$/.test(currency) ? currency : 'USD' }).format(cents / 100);
const date = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const stock = { in_stock: 'In stock', out_of_stock: 'Out of stock', unknown: 'Stock unknown' };
const labels: Record<string, string> = { usb_c_audio: 'USB-C audio', bluetooth: 'Bluetooth', headset: 'Headphones or headset' };
const readable = (value: string) => labels[value] ?? value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ');

const reasons: Record<string, string> = {
  STOCK_UNKNOWN: 'Stock availability couldn’t be confirmed.',
  CATEGORY_UNKNOWN: 'The product type is unclear.',
  CATEGORY_CONFLICT: 'The listing gives conflicting information about the product type.',
  CONNECTIVITY_UNKNOWN: 'The listing doesn’t confirm how this option connects.',
  CONNECTIVITY_CONFLICT: 'The listing gives conflicting information about how this option connects.',
  KEYBOARD_TYPE_UNKNOWN: 'The listing doesn’t confirm the keyboard switch type.',
  KEYBOARD_TYPE_CONFLICT: 'The listing gives conflicting information about the switch type.',
  EXCLUSION_UNKNOWN: 'The listing doesn’t confirm whether this option includes something you excluded.',
};

const limitations: Record<string, string> = {
  SELLER_NOT_VERIFIED: 'Merchant verification pending. Discovery is not purchase authorization.',
  PROVIDER_REPORTED_EVIDENCE: 'Listing details are provider-reported, not independently verified.',
  OBSERVATION_TIME_UNKNOWN: 'The last listing update is unknown.',
  CONDITION_INFERRED: 'Item condition was inferred from the listing.',
  CONDITION_UNKNOWN: 'Item condition is unknown.',
  OPTIONS_INFERRED: 'Shopify inferred the listed options. Check them with the retailer.',
  PRODUCT_LEVEL_SPECIFICATIONS: 'Specifications describe the product and may vary by option.',
  RATING_UNKNOWN: 'No rating was supplied.',
  SHIPPING_ESTIMATE_ONLY: 'Shipping can change at the retailer.',
  SHIPPING_UNKNOWN: 'No shipping estimate was supplied.',
};

function shippingCost(option: PresentedOffer['shipping_estimates'][number], price: number | null) {
  if (option.currency && option.currency !== 'USD') return null;
  return option.price_cents === 0 && option.free_over_cents && (price == null || price <= option.free_over_cents)
    ? null : option.price_cents;
}

function shipping(option: PresentedOffer['shipping_estimates'][number], itemPrice: number | null) {
  const { free_over_cents, earliest, latest } = option;
  const price_cents = shippingCost(option, itemPrice);
  const timing = earliest && latest ? date(earliest) + ' – ' + date(latest)
    : earliest ? 'From ' + date(earliest) : latest ? 'By ' + date(latest) : null;
  const cost = price_cents === 0 ? 'Estimated free shipping'
    : price_cents === null ? 'Shipping cost unknown' : 'Est. shipping ' + price(price_cents);
  return [cost, option.title, free_over_cents ? 'Free over ' + price(free_over_cents) : null, timing].filter(Boolean).join(' · ');
}

function Photo({ item }: { item: PresentedOffer }) {
  const [failed, setFailed] = useState(false);
  const demoImage = item.product_id.startsWith('demo-')
    ? `${import.meta.env.BASE_URL}demo-products/${item.product_id.slice(5)}.svg` : null;
  const source = demoImage ?? item.image_url;
  return item.image_url && !failed
    ? <img src={source ?? undefined} alt={item.title} referrerPolicy="no-referrer" onError={() => setFailed(true)} />
    : demoImage ? <img src={demoImage} alt={item.title} />
    : <span>Image unavailable</span>;
}

function Rating({ rating }: { rating: PresentedOffer['rating'] }) {
  if (!rating) return null;
  return <span className="shop-rating">
    <Star size={14} fill="currentColor" aria-hidden="true" />
    {rating.value}/{rating.scale_max}
    {rating.count !== null && <span aria-label={rating.count + ' reviews'}>({rating.count.toLocaleString('en-US')})</span>}
  </span>;
}

function RetailerLink({ item }: { item: PresentedOffer }) {
  if (item.policy?.controlled) return <span>Controlled demonstration · Sandbox only</span>;
  if (!/^https?:\/\//i.test(item.product_url)) return null;
  return <a className="shop-retailer-link" href={item.product_url} target="_blank" rel="noopener noreferrer"
    aria-label={'View at retailer — ' + item.title}>View at retailer <ArrowUpRight size={17} aria-hidden="true" /></a>;
}

function OpenQuestions({ item }: { item: PresentedOffer }) {
  const explanations = [...new Set(item.reasons.map(({ code, field }) => {
    if (code === 'DETAIL_CONFLICT') return 'The listing and product details disagree about ' + (field || 'this option').replaceAll('_', ' ') + '.';
    if (code === 'REQUIRED_UNKNOWN' && field) {
      if (field === 'item_plus_shipping') return 'The price including shipping is unconfirmed.';
      if (field === 'payable_total') return 'The final amount including charges is unconfirmed.';
      return 'Unconfirmed requirement — ' + readable(field);
    }
    if (code === 'EXCLUSION_UNKNOWN' && field === 'brand') return 'The brand is unclear, so we can’t rule out an excluded brand.';
    return reasons[code] ?? 'The listing doesn’t confirm one of your requirements.';
  }))];
  return explanations.map(message => <p className="shop-reason" key={message}>{message}</p>);
}

function variantSpecs(item: PresentedOffer) {
  if (item.evidence_limitations?.includes('PRODUCT_LEVEL_SPECIFICATIONS')) return [];
  return Object.entries(item.specifications ?? {}).filter(([key]) =>
    /^(colou?r|size|style|variant|finish|switch(?:[ _]type)?|layout)$/i.test(key));
}

type OpenOffer = (item: PresentedOffer, trigger: HTMLButtonElement) => void;

function Compare({ items }: { items: PresentedOffer[] }) {
  const missing = 'Unavailable';
  const fields = (specs: PresentedOffer['specifications']) => Object.entries(specs ?? {})
    .map(([key, value]) => readable(key) + ': ' + (typeof value === 'boolean' ? value ? 'Yes' : 'No'
      : key === 'refresh_rate' && typeof value === 'number' ? value + ' Hz' : value)).join(' · ');
  const rows: [string, (offer: PresentedOffer) => React.ReactNode, boolean?][] = [
    ['Product', i => <strong>{i.title}</strong>],
    ['Selected variant', i => fields(Object.fromEntries(variantSpecs(i))) || i.variant_id],
    ['Price', i => price(i.price_cents, i.currency)],
    ['Estimated shipping', i => i.shipping_estimates.map(q => shipping(q, i.price_cents)).join(' / '), true],
    ['Tax', i => i.policy?.controlled ? '$0 · controlled demo terms' : 'Not confirmed', true],
    ['Payable total', i => i.policy?.controlled ? price(i.price_cents, i.currency) : 'Not established', true],
    ['Estimated subtotal', i => i.shipping_estimates.map(q => {
      const cost = shippingCost(q, i.price_cents);
      return (cost == null || i.price_cents == null || i.currency !== q.currency ? missing : price(i.price_cents + cost, i.currency)) + (q.title ? ' · ' + q.title : '');
    }).join(' / '), true],
    ['Rating', i => i.rating && i.rating.value + '/' + i.rating.scale_max + (i.rating.scope === 'product' ? ' overall' : ''), true],
    ['Reviews', i => i.rating?.count?.toLocaleString(), true],
    ['Availability', i => stock[i.availability]],
    ['Merchant', i => i.seller.name || i.retailer.domain],
    ['Verification stage', i => i.policy?.controlled ? 'Controlled demo registry · no independent merchant verification' : i.seller.verified === false ? 'Not verified' : i.seller.verified ? 'Merchant evidence checked for this discovery result' : missing],
    ['Specifications', i => fields(i.specifications)],
    ['Product details (may vary)', i => fields(i.product_specifications ?? null)],
    ['Inferred options', i => i.options?.map(o => o.name + ': ' + o.label).join(' · ')],
    ['Evidence limits', i => [...i.reasons.map(r => reasons[r.code] || r.message),
      ...i.evidence_limitations.map(c => limitations[c] || readable(c.toLowerCase()))].join(' ') || 'None reported'],
    ['Retailer', i => <RetailerLink item={i} />],
  ];
  const visibleRows = rows.filter(([, render, optional]) => !optional || items.some(item => {
    const value = render(item);
    return value != null && value !== '' && value !== missing;
  }));
  return <section className="comparison">
    <h2>Product comparison</h2>
    <p>Estimates include the item and shipping before tax. Check final charges before approving or visiting a retailer.</p>
    <div className="comparison-scroll" role="region" aria-label="Scrollable product comparison" tabIndex={0}>
    {visibleRows.map(([name, render]) => <div className="compare-line" key={name} style={{'--count': items.length} as React.CSSProperties}>
      <span>{name}</span>{items.map((i, index) => <div key={index}>
        <span className="visually-hidden">{i.title}: </span>{render(i) || missing}
      </div>)}
    </div>)}
    </div>
  </section>;
}

function Offer({ decisionAction, item, open, recommended, selected, toggle, createMandate }: { decisionAction?: {label:string;show:()=>void}; selected: PresentedOffer[]; toggle: () => void; item: PresentedOffer; open: OpenOffer; recommended: boolean; createMandate?: (item: PresentedOffer) => void }) {
  const variant = variantSpecs(item).slice(0, 2).map(([name, value]) => readable(name) + ': ' + value).join(' · ');
  return <article className="shop-item">
    <button type="button" className="shop-image" aria-haspopup="dialog" aria-label={'View details for ' + item.title}
      onClick={event => open(item, event.currentTarget)}><Photo item={item} /></button>
    <div className="shop-meta"><span>{item.retailer.domain}{item.seller.name && item.seller.name !== item.retailer.domain && ' · ' + item.seller.name}</span><Rating rating={item.rating} /></div>
    <h3><button type="button" aria-haspopup="dialog" onClick={event => open(item, event.currentTarget)}>{item.title}</button></h3>
    {variant && <p>{variant}</p>}
    {item.policy && <div className="shop-policy"><strong>{item.policy.label}</strong>{item.policy.messages.map((message, index) => <p key={index}>{message}</p>)}</div>}
    {recommended && item.ranking && <div className="shop-pick">
      <strong>Recommended</strong>
      <p>{item.ranking.summary}</p>
      <details>
        <summary>Why this product?</summary>
        <ul>{[...item.ranking.reasons, ...item.ranking.tradeoffs].map(line => <li key={line}>{line}</li>)}</ul>
      </details>
    </div>}
    {item.evidence_limitations?.includes('SELLER_NOT_VERIFIED') && <p className="shop-reason">Merchant verification pending</p>}
    <OpenQuestions item={item} />
    <div className="shop-price"><strong>{price(item.price_cents, item.currency)}</strong><span>{stock[item.availability]}</span></div>
    <div className="shop-shipping">
      <Truck size={17} aria-hidden="true" />
      <span>{item.policy?.controlled ? 'Shipping $0 · tax $0 · no goods shipped' : item.shipping_estimates.length ? shipping(item.shipping_estimates[0], item.price_cents) : 'Shipping estimate unavailable'}</span>
    </div>
    <RetailerLink item={item} />
    {createMandate && <button className="button button-outline button-sm shop-mandate-action" type="button" onClick={() => createMandate(item)}>Create mandate</button>}
    {decisionAction && <button type="button" className="mbtn" onClick={decisionAction.show}>{decisionAction.label}</button>}
    <label className="tick"><input type="checkbox" checked={selected.some(value => value.offer_id === item.offer_id)} onChange={toggle}
      disabled={selected.length === 3 && !selected.some(value => value.offer_id === item.offer_id)} />Compare<span className="visually-hidden"> {item.title}</span></label>
  </article>;
}

function Details({ item, createMandate }: { item: PresentedOffer; createMandate?: (item: PresentedOffer) => void }) {
  const { rating, shipping_estimates: estimates } = item;
  const notes = (item.evidence_limitations ?? []).map(code => limitations[code]).filter(Boolean);
  const specs = Object.entries({ ...(item.brand && { brand: item.brand }),
    ...(item.manufacturer && { manufacturer: item.manufacturer }), ...(item.model && { model: item.model }),
    ...(item.condition?.length && { condition: item.condition.join(', ') }), ...item.specifications });
  const variant = variantSpecs(item);
  const general = Object.entries(item.product_specifications ?? {}).filter(([key]) => !Object.hasOwn(item.specifications ?? {}, key));
  return <>
    <div className="shop-detail-bar">
      <span>Product details</span>
      <Dialog.Close aria-label="Close product details"><X size={22} aria-hidden="true" /></Dialog.Close>
    </div>
    <div className="shop-detail-body">
      <div className="shop-image"><Photo item={item} /></div>
      <Dialog.Title>{item.title}</Dialog.Title>
      {item.variant_id && <p>Variant · {item.variant_id}</p>}
      {item.policy && <section><h3>{item.policy.label}</h3>{item.policy.messages.map((message, index) => <p key={index}>{message}</p>)}</section>}
      <p>{item.seller.name || item.retailer.domain}{item.seller.name && ' · ' + item.retailer.domain}</p>
      <div className="shop-price"><strong>{price(item.price_cents, item.currency)}</strong> {item.currency}<span>{stock[item.availability]}</span></div>
      {rating && <p>Rating {rating.value}/{rating.scale_max}{rating.count !== null &&
        ' · ' + rating.count.toLocaleString('en-US') + (rating.count === 1 ? ' review' : ' reviews')}
        {rating.scope === 'product' && ' · Overall product'}</p>}
      <RetailerLink item={item} />
      {createMandate && <button className="button button-primary shop-mandate-action" type="button" onClick={() => createMandate(item)}>Create mandate</button>}
      <OpenQuestions item={item} />
      {variant.length > 0 && <DetailFields title="Variant details" fields={variant} />}
      {!!item.options?.length && <DetailFields title="Inferred options" fields={item.options.map(o => [o.name, o.label])} />}
      {specs.some(field => !variant.some(([key]) => field[0] === key)) &&
        <DetailFields title="Specifications" fields={specs.filter(field => !variant.some(([key]) => field[0] === key))} />}
      {general.length > 0 && <DetailFields title="Product specifications · may vary by option" fields={general} />}
      <section><h3>Shipping and tax</h3>
        {item.policy?.controlled ? <p>$0 shipping · $0 tax under controlled demonstration terms. No goods are shipped.</p>
          : estimates.length ? <ul>{estimates.map((option, i) => <li key={i}>{shipping(option, item.price_cents)}</li>)}</ul> : <p>No estimate available</p>}
      </section>
      {notes.length > 0 && <section><h3>About this listing</h3><ul>{notes.map(note => <li key={note}>{note}</li>)}</ul></section>}
    </div>
  </>;
}

function DetailFields({ title, fields }: { title: string; fields: [string, string | number | boolean][] }) {
  return <section><h3>{title}</h3><dl>{fields.map(([key, value]) => <div key={key}>
    <dt>{readable(key)}</dt><dd>{typeof value === 'boolean' ? (value ? 'Yes' : 'No') : value}</dd>
  </div>)}</dl></section>;
}

function constraintLabel({ field, value, operator, unit }: DiscoveryConstraint) {
  if (typeof value === 'boolean') return readable(field);
  if (typeof value === 'string') return readable(value) + (field === 'switch_type' ? ' switches' : '');
  const comparison = { LT: 'Under', LTE: 'Up to', GT: 'Above', GTE: 'At least', EQ: 'Exactly' }[operator];
  const amount = unit === 'USD_CENTS' ? price(value) : value + ' ' + unit;
  const scope = field === 'item_plus_shipping' ? ' including shipping' : field === 'payable_total' ? ' total'
    : field === 'item_price' ? ' per item' : '';
  return comparison + ' ' + amount + scope;
}

export function Results({ decisionFor, data, draft, defaultCatalogue = false, createMandate }: { decisionFor?: (item:PresentedOffer)=>{label:string;show:()=>void}; data: PresentedResults; draft: string; defaultCatalogue?: boolean; createMandate?: (item: PresentedOffer) => void }) {
  const [selected, select] = useState<PresentedOffer[]>([]);
  const [comparing, compare] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const [item, setItem] = useState<PresentedOffer | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const { item_price, query, category, attributes, exclude, market } = data.context;
  const cap = item_price && (item_price.comparator === 'LT' ? 'Under ' : 'Up to ') + price(item_price.max_cents) + ' per item';
  const count = data.matches.length;
  const intent = data.intent;
  const constraints = intent ? [...intent.required.map(constraintLabel),
    intent.preferred.length > 0 && 'Prefer ' + intent.preferred.map(constraintLabel).join(', '),
    intent.excluded.length > 0 && 'Exclude ' + intent.excluded.map(constraintLabel).join(', '),
    intent.sort && ({ rating: 'Highest rated first', item_price: 'Lowest price first', value: 'Best value', sales: 'Best-selling requested' })[intent.sort.field],
    market.country + ' market · ' + market.currency].filter(Boolean).join(' · ')
    : [cap, category && readable(category), ...(attributes?.connectivity ?? []).map(readable),
    attributes?.keyboard_type && readable(attributes.keyboard_type) + ' switches',
    exclude?.length && 'Exclude ' + exclude.map(value => labels[value] ?? value).join(', '),
    (market?.country ?? 'US') + ' market · ' + (market?.currency ?? 'USD')].filter(Boolean).join(' · ');

  const open: OpenOffer = (offer, button) => {
    trigger.current = button;
    setItem(offer);
  };
  const grid = (offers: PresentedOffer[]) => <div className="shop-grid">{offers.map(offer =>
    <Offer decisionAction={decisionFor?.(offer)} key={JSON.stringify([offer.product_id, offer.variant_id, offer.offer_id, offer.image_url])} item={offer} open={open} selected={selected} createMandate={createMandate}
      toggle={() => select(list => list.some(value => value.offer_id === offer.offer_id) ? list.filter(x => x.offer_id !== offer.offer_id) : [...list, offer].slice(0, 3))}
      recommended={offer.outcome === 'MATCH' && offer.offer_id === data.recommended_offer_id} />)}
  </div>;

  return <>
    <section className="shop-context">
      <h2>{defaultCatalogue ? 'Explore demo products' : count ? count + (count === 1 ? ' matching product' : ' matching products') : 'No matches found'}</h2>
      {!defaultCatalogue && draft.trim() !== query && <p>For “{query}”</p>}
      <p>{constraints}</p>
      {data.warnings.map(({ code, message }) => <p key={code} className="shop-warning">
        {code === 'BOUNDED_PROVIDER_SAMPLE' ? 'Selected live listings. Check final price and shipping at the retailer.'
          : code === 'DISPLAY_LIMIT' ? 'Showing part of the selection. Try a more specific search.' : message}
      </p>)}
    </section>
    {selected.length > 0 && <div ref={bar} className="compare-bar actions">
      <span role="status">{selected.length} of 3 selected</span>
      <button className="button button-primary button-sm" disabled={selected.length < 2} onClick={() => {
        compare(!comparing);
        bar.current?.scrollIntoView({ block: 'start' });
      }}>{comparing ? 'Back to results' : 'Compare products'}</button>
      <button onClick={() => { select([]); compare(false); }}>Clear</button>
    </div>}
    {comparing ? <Compare items={selected} /> : <>
    {count > 0 && grid(data.matches)}
    {!!data.blocked?.length && <section className="shop-group"><h2>Outside the mandate</h2>{grid(data.blocked)}</section>}
    {data.needs_evidence.length > 0 && <section className="shop-group">
      <h2>More information needed <span>({data.needs_evidence.length})</span></h2>
      {grid(data.needs_evidence)}
    </section>}
    </>}
    <Dialog.Root open={!!item} onOpenChange={open => { if (!open) setItem(null); }}>
      {item && <Dialog.Portal>
        <Dialog.Overlay className="shop-detail-overlay" />
        <Dialog.Content className="shop-detail" aria-describedby={undefined}
          onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus({ preventScroll: true }); }}>
          <Details item={item} createMandate={createMandate} />
        </Dialog.Content>
      </Dialog.Portal>}
    </Dialog.Root>
  </>;
}
