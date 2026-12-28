// server/src/catalogue/discovery.js
import config from '../config.js';
import { matchesRetailer } from './retailers.js';
import { createDiscoveryRequests } from './discovery-requests.js';
import { connectivityEvidence } from './taxonomy.js';
import { createHash } from 'node:crypto';
import { demoProductUrl } from './productUrl.js';
import { getMerchants, getProducts } from './index.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getDomain } from 'tldts';
import { decimalToCents, supportsCents } from '../llm/productProvenance.js';
import { publicHttpsUrl, normalizeShopifyOffers } from './normalize.js';
import { createShopifySearch } from './providers/shopify.js';

const channel3AttributionHosts = new Set(['buy.trychannel3.com', 'www.buy.trychannel3.com']);

const tokens = (value) => new Set(String(value ?? '').toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((part) => part.length > 1));
// trusted_domains.json is editable configuration for source labeling, not a safety guarantee.
const trustedDomains = new Set(JSON.parse(readFileSync(fileURLToPath(new URL('./trusted_domains.json', import.meta.url)), 'utf8')));
function registrableDomain(value) {
  const host = String(value ?? '').toLowerCase().replace(/^www\./, '');
  return getDomain(host) ?? host;
}
function marketplacePriority(product) {
  if (product.first_party === true) return 2;
  return trustedDomains.has(registrableDomain(product.domain)) ? 1 : 0;
}
function rank(product, queryTerms) {
  const haystack = tokens(`${product.title} ${product.category} ${product.brand ?? ''} ${product.description}`);
  return [...queryTerms].reduce((score, term) => score + (haystack.has(term) ? 1 : 0), 0);
}
function demoRank(product, queryTerms) {
  const haystack = tokens(`${product.title} ${product.category_hint ?? product.category ?? ''}`);
  return [...queryTerms].reduce((score, term) => score + (haystack.has(term) ? 1 : 0), 0);
}
function pageRows(body) {
  if (Array.isArray(body)) return body;
  // Channel3's HTTP search response is a paginated Page whose products live
  // in `data`. Accept the common SDK/wrapper forms as well for proxy setups.
  const candidates = [body?.data, body?.items, body?.products, body?.results,
    body?.data?.items, body?.data?.products, body?.data?.results];
  const rows = candidates.find(Array.isArray);
  if (!rows) throw new Error('Channel3 returned an unexpected search response');
  return rows;
}
function priceInCents(value) {
  if (value && typeof value === 'object') {
    if (value.minor_units != null) return Number.isSafeInteger(value.minor_units) && value.minor_units > 0 ? value.minor_units : null;
    return priceInCents(value.amount ?? value.value ?? value.price);
  }
  const cents = decimalToCents(value);
  return cents !== null && cents > 0 ? cents : null;
}
function normalizeCategory(value) {
  if (value && typeof value === 'object') value = value.title ?? value.slug;
  const text = String(value ?? '').toLocaleLowerCase();
  for (const category of ['mouse', 'keyboard', 'headset', 'monitor', 'webcam']) {
    if (new RegExp(`\\b${category}s?\\b`).test(text)) return category;
  }
  return value == null || String(value).trim() === '' ? 'unclear' : 'other';
}
function withSource(product, source = 'curated', baseUrl = config.APP_BASE_URL) {
  const merchantSlug = String(product.merchant_id ?? 'catalogue').toLowerCase().replace(/^m_/, '').replace(/[^a-z0-9-]/g, '') || 'catalogue';
  const domain = String(product.domain ?? `${merchantSlug}.localhost`).toLowerCase();
  return { ...product, source, domain,
    url: source === 'curated' && product.provider !== 'mg_demo' ? demoProductUrl(product, baseUrl) : product.url,
    url_generated: !product.url,
    marketplace_priority: marketplacePriority({ ...product, domain }) };
}
function diverse(products, limit) {
  const counts = new Map(); const selected = [];
  for (const product of products) {
    const domain = registrableDomain(product.domain) || 'unknown';
    if ((counts.get(domain) ?? 0) >= 3) continue;
    counts.set(domain, (counts.get(domain) ?? 0) + 1); selected.push(product);
    if (selected.length >= limit) break;
  }
  return selected;
}

// Keep multiple canonical attribute values, including contradictions, for deterministic assessment.
function channelSpecifications(entry) {
  const specs = { ...(entry.specifications ?? {}) };
  for (const [key, raw] of Object.entries(entry.structured_attributes ?? {})) {
    const values = (Array.isArray(raw) ? raw : [raw]).filter(v => typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number');
    if (!values.length) continue;
    const name = key.replaceAll('-', '_');
    const prior = specs[name];
    specs[name] = prior === undefined && values.length === 1 ? values[0] : [...new Set([prior, ...values].filter(v => v !== undefined))].join(' / ');
  }
  return Object.keys(specs).length ? specs : null;
}

function channelConflicts(specs) {
  const evidence = connectivityEvidence(Object.entries(specs ?? {}).filter(([key]) => /connect|wireless|bluetooth/i.test(key)).map(([,value]) => String(value)).join(' '));
  return [...evidence.present].some(value => evidence.absent.has(value)) ? ['connectivity'] : [];
}

export function createDiscovery({ fetchImpl = (...args) => fetch(...args), settings = config,
  catalogueProducts = getProducts, merchants = getMerchants, clock = Date.now } = {}) {
  let lastProvider = settings.CHANNEL3_API_KEY ? 'channel3' : 'curated';
  const searchShopify = createShopifySearch({ fetchImpl, settings });
  const shareChannel3 = createDiscoveryRequests({ clock });
  async function channel3(query, limit, signal, allowedDomains = [], maxPriceCents = null, market) {
    if (!settings.CHANNEL3_API_KEY) return null;
    const filters = {};
    if (allowedDomains.length) filters.website_ids = allowedDomains;
    if (Number.isSafeInteger(maxPriceCents) && maxPriceCents > 0) filters.price = { max_price: maxPriceCents / 100 };
    const response = await fetchImpl(`${settings.CHANNEL3_API_URL}/v1/search`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': settings.CHANNEL3_API_KEY },
      body: JSON.stringify({ query, limit, config: { country: market?.country ?? settings.CHANNEL3_REGION, ...(market ? { currency: market.currency } : {}) }, ...(Object.keys(filters).length ? { filters } : {}) }),
      signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
    });
    if (response.status === 429 || response.status === 402) {
      const retry = response.headers.get('retry-after');
      const retryAt = retry && /^\d+$/.test(retry) ? clock() + Number(retry) * 1000 : Date.parse(retry);
      throw Object.assign(new Error('Retailer discovery unavailable'), {
        code: response.status === 429 ? 'CHANNEL3_RATE_LIMIT' : 'CHANNEL3_CREDITS', retryAt,
      });
    }
    if (!response.ok) throw new Error(`Channel3 returned HTTP ${response.status}`);
    const body = await response.json();
    const rows = pageRows(body);
    const merchantList = new Map(merchants().map((entry) => [entry.name.toLowerCase(), entry.merchant_id]));
    const results = [];
    rows.forEach((entry) => {
      const offers = Array.isArray(entry.offers) && entry.offers.length ? entry.offers : [entry.offer ?? entry];
      offers.forEach((offer) => {
        // Channel3 ProductOffer uses `price: { price, currency }`; some
        // integrations expose amount/value or an explicit cents field.
        const rawCents = offer.price_cents ?? entry.price_cents;
        const rawPrice = offer.price ?? entry.price;
        const price_cents = Number.isSafeInteger(rawCents) ? rawCents : priceInCents(rawPrice);
        const currency = offer.currency ?? offer.price?.currency ?? entry.currency;
        const url = offer.url ?? entry.url ?? entry.product_url;
        if (!entry.title || !Number.isSafeInteger(price_cents) || price_cents <= 0 || !url
          || !supportsCents(currency)) return;
        const parsedUrl = publicHttpsUrl(url);
        if (!parsedUrl || parsedUrl.port || parsedUrl.hash) return;
        const attributed = channel3AttributionHosts.has(parsedUrl.hostname);
        const merchantUrl = offer.domain && publicHttpsUrl('https://' + offer.domain + '/');
        if (offer.domain && (!merchantUrl || merchantUrl.hostname !== offer.domain || merchantUrl.port)) return;
        const domain = merchantUrl?.hostname ?? (attributed ? null : parsedUrl.hostname);
        if (!domain || channel3AttributionHosts.has(domain)) return;
        if (!attributed && domain !== parsedUrl.hostname && parsedUrl.hostname !== 'www.' + domain) return;
        if (allowedDomains.length && !allowedDomains.some(retailer => matchesRetailer(domain, retailer))) return;
        const sellerName = [offer.seller?.name, offer.merchant?.name, offer.seller, offer.merchant, offer.name]
          .find(value => typeof value === 'string' && value.trim())?.trim();
        const sellerId = offer.seller_id ?? offer.seller?.id ?? offer.merchant_id ?? offer.merchant?.id;
        const seller = sellerName ?? domain;
        const merchant_id = String(offer.merchant_id ?? entry.merchant_id ?? merchantList.get(seller.toLowerCase()) ?? `store:${registrableDomain(domain)}`);
        const product = withSource({ product_id: 'channel3:' + createHash('sha256').update(JSON.stringify([entry.id ?? entry.product_id ?? entry.title, domain, sellerId ?? sellerName ?? null, offer.variant_id ?? entry.variants?.selected ?? null, offer.condition ?? null, offer.listing_id ?? null, offer.id ?? null, parsedUrl.href])).digest('hex'),
          provider: 'channel3', provider_seller_id: offer.merchant_id, reported_seller_id: sellerId, reported_seller_name: sellerName,
          listing_id: offer.listing_id, variant_id: offer.variant_id,
          observed_at: (offer.price_cents != null || offer.price != null) && offer.url ? offer.observed_at : null,
          merchant_id, merchant_name: seller, title: String(entry.title), description: String(entry.description ?? ''),
          brand: String(entry.brand ?? ''), price_cents, currency: currency.trim().toUpperCase(),
          source_fields: { price: rawCents ?? rawPrice ?? null, currency, url, merchant_domain: domain,
            merchant: offer.merchant?.name ?? offer.merchant ?? offer.seller?.name ?? offer.seller ?? null },
          specifications: channelSpecifications(entry), condition: offer.condition, canonical_product_id: entry.id ?? entry.product_id, outbound_url: parsedUrl.href, variant_specifications: offer.specifications ?? null, shipping_estimates: offer.shipping_estimates ?? null, offer_metadata: offer,
          category: normalizeCategory(entry.category ?? entry.category_hint),
          is_bundle: typeof entry.is_bundle === 'boolean' ? entry.is_bundle : null, url: parsedUrl.toString(), domain,
          attributes: entry.attributes && typeof entry.attributes === 'object' ? entry.attributes : undefined,
          payable_total_cents: Number.isSafeInteger(offer.payable_total_cents) ? offer.payable_total_cents
            : Number.isSafeInteger(entry.payable_total_cents) ? entry.payable_total_cents : undefined,
          first_party: offer.first_party === true || entry.first_party === true, availability: ({InStock:'in stock',OutOfStock:'out of stock'})[offer.availability] ?? offer.availability ?? 'unknown',
          image_url: entry.image_url ?? entry.images?.[0]?.url ?? null }, 'channel3');
        product.marketplace_priority = marketplacePriority(product);
        results.push(product);
      });
    });
    const unique = new Map(); const conflicts = new Set();
    for (const product of results) {
      const previous = unique.get(product.product_id);
      if (previous && (previous.price_cents !== product.price_cents || previous.currency !== product.currency)) conflicts.add(product.product_id);
      if (!previous) unique.set(product.product_id, product);
    }
    return [...unique.values()].filter(p => !conflicts.has(p.product_id));
  }
  async function searchProducts(query, { limit = 12, item_query = query, category_terms = [], allowed_domains = [],
    max_price_cents = null, max_price_comparator = 'LTE', variant_id = null, discovery_only = false, market, signal } = {}) {
    // Purchase-evaluation callers still use the legacy path. A preview must opt in explicitly.
    if (discovery_only === true) {
      const tasks = [];
      if (settings.SHOPIFY_DISCOVERY_ENABLED) tasks.push(['shopify', () => searchShopify(query, { limit, signal,
        allowedDomains: allowed_domains, maxPriceCents: max_price_cents, priceComparator: max_price_comparator, variantId: variant_id })]);
      if (settings.CHANNEL3_API_KEY && !variant_id) tasks.push(['channel3', async () => {
        const domains = [...new Set(allowed_domains)].sort();
        const locale = market ?? { country: settings.CHANNEL3_REGION ?? 'US', currency: 'USD' };
        const key = JSON.stringify([query, locale.country, locale.currency, domains, limit, max_price_cents, max_price_comparator]);
        const products = await shareChannel3(key, sharedSignal =>
          channel3(query, limit, sharedSignal, domains, max_price_cents, locale), signal);
        return products.flatMap(p => normalizeShopifyOffers([{ id: p.product_id, title: p.title, brand: p.brand,
          specifications: p.specifications, categories: [{ value: p.category }], variants: [{
            id: p.variant_id || p.product_id, title: p.title, url: 'https://' + p.domain + '/', price: { amount: p.price_cents, currency: p.currency },
            observed_at: p.observed_at, availability: { available: p.availability === 'in stock' ? true : p.availability === 'out of stock' ? false : null },
            condition: typeof p.condition === 'string' ? [p.condition] : [], seller: { id: p.reported_seller_id ?? null, name: p.reported_seller_name ?? null },
            media: p.image_url ? [{ type: 'image', url: p.image_url }] : [],
            specifications: p.variant_specifications, fulfillment: { methods: p.shipping_estimates ?? [] },
          }] }], { limit, maxPrice: max_price_cents === null ? null : max_price_cents - (max_price_comparator === 'LT' ? 1 : 0), allowedDomains: allowed_domains, retrievedAt: new Date().toISOString() }).map(item => ({ ...item, source: 'channel3', discovery_provider: 'channel3', product: {...item.product, id:p.canonical_product_id ?? p.product_id}, detail_conflicts: channelConflicts(p.specifications), source_fields: p.source_fields, domain: p.domain, outbound_url: p.url, url: p.url, offer: {...item.offer, url:p.url}, retailer: {...item.retailer, domain:p.domain} })));
      }]);
      if (!tasks.length) return [];
      const settled = await Promise.allSettled(tasks.map(([, run]) => run()));
      signal?.throwIfAborted();
      if (tasks.length === 1 && settled[0].status === 'rejected') throw settled[0].reason;
      if (settled.every(result => result.status === 'rejected')) {
        throw Object.assign(new Error('No live discovery provider is available'), { code: 'DISCOVERY_UNAVAILABLE' });
      }
      const products = settled.flatMap(result => result.status === 'fulfilled' ? result.value : []);
      // Never fuse fields across sellers or variants. Suppress only byte-equivalent offer evidence.
      const seen = new Set();
      const result = products.filter(item => { const key = JSON.stringify([item.source, item.product, item.variant, item.offer]);
        if (seen.has(key)) return false; seen.add(key); return true; });
      const warnings = settled.flatMap((entry, i) => entry.status === 'rejected'
        ? [{ code: 'PROVIDER_PARTIAL_FAILURE', message: 'Some retailer results are temporarily unavailable.' }] : []);
      if (warnings.length) Object.defineProperty(result, 'providerWarnings', { value: warnings });
      return result;
    }
    const safeLimit = Math.min(12, Math.max(1, Number(limit) || 12));
    const queryTerms = new Set([...tokens(query), ...tokens(item_query), ...category_terms.flatMap((term) => [...tokens(term)])]);
    if (!queryTerms.size) return [];
    const localProducts = settings.INCLUDE_DEMO_LISTINGS ? catalogueProducts().map((product) => withSource(product, 'curated', settings.APP_BASE_URL)) : [];
    let live = null;
    try { live = await channel3(query, safeLimit, signal, allowed_domains, max_price_cents); }
    catch (error) {
      if (signal?.aborted) throw error;
      // Keep diagnostics useful without ever logging request bodies or credentials.
      const status = /HTTP (\d{3})/.exec(error?.message ?? '')?.[1];
      console.warn(`[discovery] Channel3 search failed${status ? ` (HTTP ${status})` : ''}; using curated fallback if enabled`);
      live = null;
    }
    const provider = live ? 'channel3' : 'curated';
    lastProvider = provider;
    const base = live ?? localProducts;
    const scored = base.map((product) => ({ product, score: live ? rank(product, queryTerms) : demoRank(product, queryTerms) }))
      // Channel3 already performs indexed relevance search (including semantic
      // matches); a local exact-token gate incorrectly discarded valid results.
      .filter((entry) => entry.product.source === 'channel3' || entry.score > 0)
      .sort((a, b) => b.score - a.score || a.product.price_cents - b.product.price_cents)
      .map(({ product }) => product);
    let combined = scored;
    if (settings.INCLUDE_DEMO_LISTINGS) {
      const demo = localProducts.map((product) => ({ product, score: demoRank(product, queryTerms) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.product.price_cents - b.product.price_cents)
        .slice(0, 6).map(({ product }) => product);
      const ids = new Set(combined.map((product) => `${product.domain}:${product.title.toLowerCase()}`));
      combined = [...combined, ...demo.filter((product) => !ids.has(`${product.domain}:${product.title.toLowerCase()}`))];
    }
    const reranked = combined.map((product) => ({ product, score: rank(product, queryTerms) }))
      .sort((a, b) => b.product.marketplace_priority - a.product.marketplace_priority || b.score - a.score || a.product.price_cents - b.product.price_cents)
      .map(({ product }) => product);
    return diverse(reranked, safeLimit).map((product) => ({ ...product, discovery_provider: provider }));
  }
  function getDiscoveryStatus() {
    return { provider: lastProvider, shopify_enabled: settings.SHOPIFY_DISCOVERY_ENABLED === true, channel3_enabled: Boolean(settings.CHANNEL3_API_KEY),
      demo_listings: settings.INCLUDE_DEMO_LISTINGS === true, region: settings.CHANNEL3_REGION };
  }
  return Object.freeze({ searchProducts, getDiscoveryStatus });
}

const discovery = createDiscovery();
export const searchProducts = discovery.searchProducts;
export const getDiscoveryStatus = discovery.getDiscoveryStatus;
