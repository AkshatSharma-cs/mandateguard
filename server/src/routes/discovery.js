import { Router } from 'express';
import { inventory } from '../catalogue/demo.js';
import { z } from 'zod';
import config from '../config.js';
import { searchProducts } from '../catalogue/index.js';
import { matchesRetailer } from '../catalogue/retailers.js';
import { enrichShopify } from '../catalogue/enrichment.js';
import { assessDiscoveryOffer, discoveryConstraints, matchedPreferences } from '../catalogue/filter.js';
import { rankOffers } from '../catalogue/ranking.js';
import { publicHttpsUrl } from '../catalogue/normalize.js';
import { categories, connectivity, exclusions, keyboardTypes } from '../catalogue/taxonomy.js';
import { consumeRateLimit } from '../db.js';
import { ParseError } from '../llm/mandateParser.js';
import { asyncHandler } from './mandates.js';

const retrievalLimit = 10;
const market = z.object({ country: z.literal('US'), currency: z.literal('USD') }).strict();
const category = z.enum(categories);
const modes = z.array(z.enum(connectivity)).max(connectivity.length);
const excluded = z.array(z.enum(exclusions)).max(exclusions.length);
const money = z.number().int().nonnegative();
const comparator = z.enum(['LT', 'LTE']);
const resultLimit = z.number().int().min(1).max(10);
const requestSchema = z.object({
  query: z.string().trim().min(1).max(300),
  retailers: z.array(z.string().max(253)).max(30).optional(),
  market: market.default({ country: 'US', currency: 'USD' }),
  max_price_cents: money.max(100_000_000).optional(),
  max_price_comparator: comparator.optional(),
  category: z.union([category, z.literal('headphones')]).transform(value => value === 'headphones' ? 'headset' : value).optional(),
  attributes: z.object({ connectivity: modes.optional(), keyboard_type: z.enum(keyboardTypes).optional() }).strict().optional(),
  exclude: excluded.optional(),
  limit: resultLimit.default(6),
}).strict().refine(value => !value.max_price_comparator || value.max_price_cents != null);

const publicLink = z.string().refine(value => publicHttpsUrl(value) !== null);
const timestamp = z.string().datetime({ offset: true });
const rating = z.object({ value: z.number(), count: money.nullable(), scale_min: z.number(), scale_max: z.number(),
  scope: z.enum(['variant', 'product']) });
const reason = z.object({ code: z.string(), message: z.string(), field: z.string().nullable() });
const shippingOption = z.object({
  title: z.string().nullable(),
  price_cents: money.nullable(),
  free_over_cents: money.nullable(),
  currency: z.literal('USD'),
  earliest: timestamp.nullable(),
  latest: timestamp.nullable(),
});
const specifications = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).nullable();
const publicOffer = z.object({
  source: z.string().optional(), provenance: z.record(z.string(), z.unknown()).optional(),
  product_id: z.string(), variant_id: z.string(), offer_id: z.string(), title: z.string(),
  brand: z.string().nullable(), category: category.nullable(), image_url: publicLink.nullable(),
  manufacturer: z.string().nullable(), model: z.string().nullable(),
  options: z.array(z.object({ name: z.string(), label: z.string() })),
  specifications, product_specifications: specifications,
  product_url: publicLink, retailer: z.object({ id: z.string(), domain: z.string() }),
  seller: z.object({ id: z.string().nullable(), name: z.string().nullable(), verified: z.literal(false) }),
  price_cents: money, currency: z.literal('USD'), rating: rating.nullable(),
  availability: z.enum(['in_stock', 'out_of_stock', 'unknown']),
  condition: z.array(z.string()), shipping_estimates: z.array(shippingOption),
  retrieved_at: timestamp, observed_at: timestamp.nullable(),
  discovery_only: z.literal(true), checkout_eligible: z.literal(false),
  outcome: z.enum(['MATCH', 'NEEDS_EVIDENCE']), reasons: z.array(reason), evidence_limitations: z.array(z.string()),
});

const providerStatus = z.enum(['available', 'disabled', 'rate_limited', 'unavailable']);
const rules = z.array(z.object({
  field: z.enum(['category', 'condition', 'brand', 'connectivity', 'keyboard_type', 'switch_type',
    'rechargeable', 'gaming', 'refresh_rate', 'rating', 'item_price', 'item_plus_shipping', 'payable_total']),
  operator: z.enum(['EQ', 'LT', 'LTE', 'GT', 'GTE']),
  value: z.union([z.string(), z.number(), z.boolean()]),
  unit: z.enum(['USD_CENTS', 'Hz', 'stars']).optional(),
  sourceText: z.string().optional(),
}));
const component = z.number().min(0).max(1).nullable();
const rankedOffer = publicOffer.extend({ ranking: z.object({
  score: z.number().min(0).max(1), summary: z.string().nullable(),
  components: z.object({ rating: component, affordability: component, popularity: component,
    preference: component, delivery: component }),
  reasons: z.array(z.string()), tradeoffs: z.array(z.string()),
}) });
const responseSchema = z.object({
  recommended_offer_id: z.string().nullable(),
  ranking_mode: z.enum(['best_match', 'best_value', 'cheapest', 'highest_rated', 'review_popularity']),
  intent: z.object({
    required: rules, preferred: rules, excluded: rules,
    sort: z.object({ field: z.enum(['rating', 'item_price', 'value', 'sales']), direction: z.enum(['asc', 'desc']) }).nullable(),
  }),
  context: z.object({
    query: z.string(), market, category: category.nullable(),
    item_price: z.object({ max_cents: money, comparator }).nullable(),
    attributes: z.object({ connectivity: modes, keyboard_type: z.enum(keyboardTypes).nullable() }),
    exclude: excluded,
  }),
  discovery_only: z.literal(true), checkout_eligible: z.literal(false),
  provider: z.object({ name: z.enum(['shopify', 'live']), status: providerStatus }),
  warnings: z.array(z.object({ code: z.string(), message: z.string() })),
  counts: z.object({ candidates: money, match: money, needs_evidence: money, reject: money, shown: money }),
  limits: z.object({ retrieval: resultLimit, display: resultLimit }),
  matches: z.array(rankedOffer), needs_evidence: z.array(publicOffer),
  rejections: z.record(z.string(), money),
});

function shippingEstimates(offer) {
  const options = [];
  for (const method of offer.shipping_estimates ?? []) {
    for (const option of Array.isArray(method.options) ? method.options : []) {
      const total = money.safeParse(option?.total?.currency === 'USD' ? option.total.amount : null);
      const free = money.safeParse(option?.free_threshold?.currency === 'USD' ? option.free_threshold.amount : null);
      const earliest = timestamp.safeParse(option?.earliest_fulfillment_time);
      const latest = timestamp.safeParse(option?.latest_fulfillment_time);
      if (!(total.success || earliest.success || latest.success)) continue;
      options.push({ title: typeof option?.title === 'string' ? option.title : null,
        price_cents: total.data ?? null, free_over_cents: free.data ?? null, currency: 'USD',
        earliest: earliest.data ?? null, latest: latest.data ?? null });
    }
  }
  return options.slice(0, 4);
}

function project(candidate, assessment) {
  const { product, variant, offer, retailer, seller } = candidate;
  const score = variant.rating ?? product.rating;
  const shipping = shippingEstimates(offer);
  return {
    ...assessment,
    product_id: product.id, variant_id: variant.id, offer_id: offer.id,
    source: candidate.discovery_provider ?? candidate.source ?? 'shopify', provenance: candidate.discovery_provenance, title: candidate.title, brand: product.brand, image_url: candidate.image_url,
    manufacturer: product.manufacturer, model: product.model, options: variant.options,
    specifications: candidate.specifications, product_url: offer.url,
    product_specifications: variant.specifications ? product.specifications : null,
    retailer: { id: retailer.id, domain: retailer.domain },
    seller: { id: seller.id, name: seller.name, verified: false },
    price_cents: offer.price.amount, currency: offer.price.currency,
    rating: score ? { ...score, scope: variant.rating ? 'variant' : 'product' } : null,
    availability: offer.available === true ? 'in_stock' : offer.available === false ? 'out_of_stock' : 'unknown',
    condition: offer.condition, shipping_estimates: shipping,
    retrieved_at: candidate.retrieved_at, observed_at: candidate.observed_at,
    discovery_only: true, checkout_eligible: false,
    evidence_limitations: [
      'SELLER_NOT_VERIFIED', 'PROVIDER_REPORTED_EVIDENCE',
      ...(variant.options.length ? ['OPTIONS_INFERRED'] : []),
      ...(candidate.observed_at ? [] : ['OBSERVATION_TIME_UNKNOWN']),
      ...(offer.condition.length ? ['CONDITION_INFERRED'] : ['CONDITION_UNKNOWN']),
      ...(variant.specifications == null && product.specifications ? ['PRODUCT_LEVEL_SPECIFICATIONS'] : []),
      ...(score ? [] : ['RATING_UNKNOWN']),
      shipping.length ? 'SHIPPING_ESTIMATE_ONLY' : 'SHIPPING_UNKNOWN',
    ],
  };
}

const providerWarnings = {
  available: { code: 'BOUNDED_PROVIDER_SAMPLE', message: 'Results cover bounded live provider searches.' },
  disabled: { code: 'DISCOVERY_DISABLED', message: 'No live discovery provider is configured.' },
  rate_limited: { code: 'PROVIDER_RATE_LIMITED', message: 'Shopify is limiting searches. Try again later.' },
  unavailable: { code: 'PROVIDER_UNAVAILABLE', message: 'Live discovery providers are unavailable. Retry your search.' },
};

function searchResponse(constraints, candidates, status, demo = false) {
  const confirmed = [];
  const needsEvidence = [];
  const rejections = {};
  for (const candidate of candidates) {
    const assessment = assessDiscoveryOffer(candidate, constraints);
    if (assessment.outcome === 'REJECT') {
      const { code } = assessment.reasons[0];
      rejections[code] = (rejections[code] ?? 0) + 1;
    } else {
      const item = project(candidate, assessment);
      if (demo) {
        item.evidence_limitations = ['CONTROLLED_DEMO', 'SELLER_NOT_VERIFIED', 'RATING_UNKNOWN'];
        item.policy = { controlled: true, label: 'Controlled demo registry', messages: ['Registry evidence covers this synthetic inventory only; no independent real-world merchant verification is claimed.'] };
      }
      if (assessment.outcome === 'MATCH') confirmed.push({ ...item, matched_preferences: matchedPreferences(candidate, constraints) });
      else needsEvidence.push(item);
    }
  }
  const { intent } = constraints;
  const { matches, mode, recommended_offer_id } = rankOffers(confirmed, constraints);
  needsEvidence.sort((a, b) => a.offer_id.localeCompare(b.offer_id));
  const warnings = [demo ? { code: 'CONTROLLED_DEMO', message: 'Discovery results come from a controlled demonstration registry. They do not establish independent real-world merchant verification; no real goods are shipped.' } : providerWarnings[status]];
  if (intent.sort?.field === 'rating' && mode === 'best_match' && matches.length) {
    warnings.push({ code: 'RATINGS_UNAVAILABLE', message: 'Comparable ratings are unavailable. Showing best matches.' });
  }
  if (intent.sort?.field === 'sales') warnings.push({ code: 'SALES_UNAVAILABLE', message: mode === 'review_popularity'
    ? 'Sales data is unavailable. Showing popularity by review count instead.'
    : 'Sales and review counts are unavailable. Showing best matches.' });
  const shownMatches = matches.slice(0, constraints.limit);
  const shownPending = needsEvidence.slice(0, constraints.limit - shownMatches.length);
  const shown = shownMatches.length + shownPending.length;
  const { query, market: marketContext, category: requestedCategory, item_price, attributes, exclude } = constraints;
  const response = {
    intent, recommended_offer_id, ranking_mode: mode,
    context: { query, market: marketContext, category: requestedCategory, item_price, attributes, exclude },
    discovery_only: true, checkout_eligible: false,
    provider: { name: demo ? 'demo' : 'shopify', status },
    warnings: [...warnings, ...(shown < matches.length + needsEvidence.length
      ? [{ code: 'DISPLAY_LIMIT', message: 'More candidates passed filtering than the display limit can show.' }] : [])],
    counts: { candidates: candidates.length, match: matches.length, needs_evidence: needsEvidence.length,
      reject: candidates.length - confirmed.length - needsEvidence.length, shown },
    limits: { retrieval: retrievalLimit, display: constraints.limit },
    matches: shownMatches, needs_evidence: shownPending, rejections,
  };
  return demo ? response : responseSchema.parse(response);
}

export function createDiscoveryRouter({ search = searchProducts, rateLimit = consumeRateLimit,
  settings = config, isEnabled = () => settings.SHOPIFY_DISCOVERY_ENABLED || Boolean(settings.CHANNEL3_API_KEY) } = {}) {
  const router = Router();
  // Mounted under the existing /api session and CSRF middleware.
  router.post('/search', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Enter valid discovery search parameters.' } });
    const availableRetailers = settings.CHANNEL3_DISCOVERY_RETAILERS ?? config.CHANNEL3_DISCOVERY_RETAILERS;
    const selectedRetailers = [...new Set(parsed.data.retailers ?? [])].sort();
    if (selectedRetailers.some(domain => !availableRetailers.includes(domain))) {
      return res.status(400).json({ error: { code: 'UNSUPPORTED_RETAILER', message: 'Select retailers from the available list.' } });
    }
    let constraints;
    try {
      constraints = discoveryConstraints(parsed.data);
    } catch (error) {
      if (!(error instanceof ParseError)) throw error;
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: error.message } });
    }
    if (!isEnabled()) return res.status(503).json(searchResponse(constraints, [], 'disabled'));
    const quota = await rateLimit('discovery:' + req.auth.user_id, { limit: 10, windowMs: 60_000 });
    if (!quota.allowed) {
      res.set('Retry-After', String(Math.max(1, Math.ceil(quota.retry_after_ms / 1000))));
      return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many discovery searches. Try again later.' } });
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    try {
      if (res.destroyed) return;
      const found = await search(constraints.provider_query, {
        discovery_only: true, allowed_domains: selectedRetailers, market: constraints.market, limit: retrievalLimit, max_price_cents: constraints.item_price?.max_cents ?? null,
        max_price_comparator: constraints.item_price?.comparator ?? 'LTE', signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const candidates = selectedRetailers.length
        ? found.filter(item => selectedRetailers.some(retailer => matchesRetailer(item.retailer?.domain, retailer)))
        : found;
      const retailers = { available: availableRetailers, selected: selectedRetailers };
      if (settings.SHOPIFY_ENRICHMENT_ENABLED && candidates.every(item => item.source === 'shopify')) {
        const enriched = await enrichShopify(candidates, constraints, search, controller.signal, settings);
        if (controller.signal.aborted) return;
        return res.json({ ...searchResponse(constraints, enriched.candidates, 'available'), enrichment: enriched.metrics, retailers });
      }
      const response = searchResponse(constraints, candidates, 'available');
      response.provider.name = 'live';
      response.warnings.push(...(found.providerWarnings ?? []));
      if (selectedRetailers.length && !response.counts.shown) response.warnings.push({
        code: 'NO_SELECTED_RETAILER_OFFERS', message: 'No offers match this search at the selected retailers.',
      });
      return res.json({ ...response, retailers });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (['SHOPIFY_RATE_LIMIT', 'CHANNEL3_RATE_LIMIT'].includes(error?.code)) {
        if (Number.isFinite(error.retryAt)) res.set('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))));
        return res.status(429).json(searchResponse(constraints, [], 'rate_limited'));
      }
      const response = searchResponse(constraints, [], 'unavailable');
      if (error?.code === 'CHANNEL3_CREDITS') response.warnings = [{
        code: 'DISCOVERY_CREDIT_LIMIT', message: 'Retailer search has reached its usage limit. Try again later.',
      }];
      return res.status(503).json(response);
    } finally {
      res.off('close', cancel);
    }
  }));
  return router;
}

export default createDiscoveryRouter();

export function demoDiscovery(req, res) {
  if (!config.INCLUDE_DEMO_LISTINGS) return res.status(404).json({ error: { message: 'Demonstration inventory is unavailable.' } });
  const input = requestSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: { message: 'Enter valid search parameters.' } });
  let constraints;
  try { constraints = discoveryConstraints(input.data); }
  catch (error) {
    if (!(error instanceof ParseError)) throw error;
    return res.status(400).json({ error: { message: error.message } });
  }
  const observed = new Date().toISOString();
  const candidates = inventory().map(item => ({
    title: item.title, specifications: item.specifications, image_url: null, retrieved_at: observed, observed_at: observed,
    product: { id: item.product_id, title: item.title, brand: null, manufacturer: null, model: null,
      categories: [{ value: item.category }], specifications: null, rating: null },
    variant: { id: item.variant_id, title: item.title, options: Object.entries(item.specifications ?? {}).map(([name, value]) => ({ name, label: String(value) })), specifications: item.specifications, rating: null },
    offer: { id: item.product_id, variant_id: item.variant_id, url: item.url,
      price: { amount: item.price_cents, currency: item.currency }, available: item.in_stock,
      condition: [], shipping_estimates: [{ options: [{ title: 'Demonstration terms', total: { amount: 0, currency: 'USD' } }] }] },
    retailer: { id: item.merchant_id, domain: item.domain },
    seller: { id: item.merchant_id, name: item.merchant_name },
  }));
  res.set('Cache-Control', 'no-store');
  return res.json(searchResponse(constraints, candidates, 'available', true));
}
