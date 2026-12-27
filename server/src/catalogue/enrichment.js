import { assessDiscoveryOffer } from './filter.js';

function sameOffer(base, detail) {
  return base.product.id === detail.product.id && base.variant.id === detail.variant.id
    && detail.offer.variant_id === base.variant.id && base.offer.id === detail.offer.id
    && base.offer.seller_id === detail.offer.seller_id && base.offer.retailer_id === detail.offer.retailer_id
    && base.offer.provider_id === detail.offer.provider_id && base.offer.listing_id === detail.offer.listing_id
    && (!base.variant.sku || !detail.variant.sku || base.variant.sku === detail.variant.sku);
}

const keyOf = key => key.trim().toLowerCase().replace(/[ _-]+/g, '_');

function combine(base, detail, metrics) {
  // Keep the original offer, URL and observation times. Track the origin of additions separately.
  const product = { ...base.product };
  const variant = { ...base.variant };
  const offer = { ...base.offer };
  const conflicts = new Set();
  const fields = new Map();
  function fill(target, source, key, origin = key) {
    if (source[key] == null) return;
    if (target[key] == null) {
      target[key] = source[key];
      fields.set(origin, detail.discovery_provenance[origin]);
    } else if (String(target[key]).toLowerCase() !== String(source[key]).toLowerCase()) conflicts.add(key);
  }
  for (const key of ['brand', 'manufacturer', 'model']) fill(product, detail.product, key);
  fill(offer, detail.offer, 'available', 'availability');
  if (offer.price.amount !== detail.offer.price.amount || offer.price.currency !== detail.offer.price.currency) conflicts.add('price');
  for (const [target, source, scope] of [[variant, detail.variant, 'variant'], [product, detail.product, 'product']]) {
    const entries = new Map(Object.entries(target.specifications ?? {}).map(([k, v]) => [keyOf(k), v]));
    for (const [key, value] of Object.entries(source.specifications ?? {})) {
      const prior = entries.get(keyOf(key));
      if (prior != null) {
        if (String(prior).toLowerCase() !== String(value).toLowerCase()) conflicts.add(key);
        continue;
      }
      entries.set(keyOf(key), value);
      target.specifications = { ...target.specifications, [key]: value };
      fields.set(scope + '.' + key, detail.discovery_provenance[scope + '_specifications']);
      metrics.specifications++;
    }
    if (source.rating) {
      if (target.rating && (target.rating.value !== source.rating.value || target.rating.scale_max !== source.rating.scale_max)) {
        conflicts.add('rating');
      } else if (!target.rating || (target.rating.count == null && source.rating.count != null)) {
        target.rating = source.rating;
        fields.set(scope + '.rating', detail.discovery_provenance[scope + '_rating']);
      }
    }
  }
  if (!variant.options.length && detail.variant.options.length) {
    variant.options = detail.variant.options;
    fields.set('options', detail.discovery_provenance.options);
  }
  if (!offer.shipping_estimates && detail.offer.shipping_estimates) {
    offer.shipping_estimates = detail.offer.shipping_estimates;
    fields.set('shipping', detail.discovery_provenance.shipping);
  }
  if (!offer.condition.length && detail.offer.condition.length) {
    offer.condition = detail.offer.condition;
    fields.set('condition', detail.discovery_provenance.condition);
  }
  if (fields.size) metrics.improved++;
  return { ...base, product, variant, offer, specifications: variant.specifications ?? product.specifications,
    detail_conflicts: [...conflicts],
    discovery_provenance: { ...base.discovery_provenance,
      detail: { fields: Object.fromEntries(fields), status: conflicts.size ? 'conflicting' : fields.size ? 'normalized' : 'unknown',
        retrieved_at: detail.retrieved_at, observed_at: detail.observed_at } } };
}

export async function enrichShopify(candidates, constraints, search, signal, settings) {
  const start = Date.now();
  const metrics = { before_match: 0, before_needs_evidence: 0, requests: 0, bound: 0, improved: 0,
    specifications: 0, failures: 0, elapsed_ms: 0, timed_out: false, rate_limited: false };
  const pending = new Map();
  for (const candidate of candidates) {
    const { outcome, reasons } = assessDiscoveryOffer(candidate, constraints);
    if (outcome === 'REJECT') continue;
    if (outcome === 'MATCH') { metrics.before_match++; continue; }
    metrics.before_needs_evidence++;
    if (!candidate.offer.seller_id || !reasons.some(reason =>
      !['item_plus_shipping', 'payable_total'].includes(reason.field) && !reason.code.endsWith('_CONFLICT'))) continue;
    const id = candidate.variant.id;
    if (!pending.has(id)) pending.set(id, { id, offers: [], mandatory: false });
    const lookup = pending.get(id);
    lookup.mandatory ||= reasons.some(reason => reason.code !== 'STOCK_UNKNOWN');
    lookup.offers.push(candidate);
  }
  const queue = [...pending.values()].sort((a, b) => Number(b.mandatory) - Number(a.mandatory))
    .slice(0, settings.SHOPIFY_DETAIL_LIMIT);
  const deadline = AbortSignal.timeout(settings.SHOPIFY_DETAIL_BUDGET_MS);
  const stop = AbortSignal.any([signal, deadline]);
  const updates = new Map();
  async function worker() {
    while (queue.length && !stop.aborted && !metrics.rate_limited) {
      const { id: variant_id, offers } = queue.shift();
      try {
        metrics.requests++;
        const details = await search('', { discovery_only: true, variant_id, signal: stop });
        if (stop.aborted) return;
        for (const base of offers) {
          const detail = details.find(row => sameOffer(base, row));
          if (!detail) continue;
          metrics.bound++;
          const merged = combine(base, detail, metrics);
          const assessment = assessDiscoveryOffer(detail, constraints);
          // A hard violation of a previously unconfirmed constraint takes priority over unrelated gaps.
          const violation = assessment.reasons[0];
          if (assessment.outcome === 'REJECT') {
            const unknown = assessDiscoveryOffer(base, constraints).reasons.some(reason => reason.field === violation.field);
            if (unknown || violation.code === 'EXCLUDED_ATTRIBUTE' ||
              ['item_price', 'payable_total', 'item_plus_shipping'].includes(violation.field)) {
              merged.detail_rejection = assessment;
            } else {
              merged.detail_conflicts.push(violation.field ?? 'product type');
            }
          }
          updates.set(base, merged);
        }
      } catch (error) {
        if (stop.aborted) return;
        metrics.failures++;
        if (error?.code === 'SHOPIFY_RATE_LIMIT') metrics.rate_limited = true;
      }
    }
  }
  const workers = Array.from({ length: Math.min(queue.length, settings.SHOPIFY_DETAIL_CONCURRENCY) }, worker);
  let cancel;
  const interrupted = new Promise(resolve => { cancel = resolve; stop.addEventListener('abort', cancel, { once: true }); });
  await Promise.race([Promise.all(workers), interrupted]);
  stop.removeEventListener('abort', cancel);
  signal.throwIfAborted();
  metrics.timed_out = deadline.aborted;
  metrics.elapsed_ms = Date.now() - start;
  return { candidates: candidates.map(row => updates.get(row) ?? row), metrics };
}
