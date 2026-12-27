import { createHash } from 'node:crypto';
import { parse } from 'tldts';

const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const array = (value) => Array.isArray(value) ? value : [];
const minorUnits = (value) => Number.isSafeInteger(value) && value >= 0;

export function publicHttpsUrl(value) {
  if (typeof value !== 'string' || value !== value.trim() || !value.startsWith('https://')) return null;
  const url = URL.parse(value);
  return url && !url.username && !url.password && parse(url.hostname).isIcann ? url : null;
}

const attributedUrl = (value) => publicHttpsUrl(value) ? value : null;

function images(media) {
  return array(media).flatMap(item => {
    const url = item?.type === 'image' ? attributedUrl(item.url) : null;
    return url ? [{ url, alt_text: text(item.alt_text) }] : [];
  });
}

function rating(value) {
  const min = value?.scale_min ?? 1;
  const max = value?.scale_max ?? 5;
  if (![min, max, value?.value].every(Number.isFinite) || min >= max
    || value.value < min || value.value > max) return null;
  return { value: value.value, count: minorUnits(value.count) ? value.count : null, scale_min: min, scale_max: max };
}

function specs(data) {
  const fields = Object.entries(data && typeof data === 'object' && !Array.isArray(data) ? data : {})
    .filter(([, value]) => typeof value === 'boolean' || Number.isFinite(value) || text(value));
  return fields.length ? Object.fromEntries(fields) : null;
}

function specifications(record) {
  const dimensions = Object.fromEntries(Object.entries(specs(record.dimensions) ?? {})
    .filter(([key]) => /^(width|height|length|depth|weight|unit)(?:_[a-z]+)?$/i.test(key)));
  return specs({ ...dimensions, connectivity: record.connectivity, dimensions: text(record.dimensions),
    refresh_rate_hz: record.refresh_rate_hz, rechargeable: record.rechargeable, switch_type: record.switch_type,
    ...specs(record.specifications) });
}

function observedAt(value, retrievedAt) {
  if (typeof value !== 'string') return null;
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!parts) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp > Date.parse(retrievedAt)) return null;
  const canonical = new Date(timestamp).toISOString();
  return canonical === `${parts[1]}.${(parts[2] ?? '').padEnd(3, '0')}Z` ? canonical : null;
}

function offerFromVariant(cluster, row, retrievedAt) {
  const clusterId = text(cluster?.id);
  const variantId = text(row?.id);
  const url = publicHttpsUrl(row?.url);
  const title = text(row?.title) ?? text(cluster?.title);
  const checkoutUrl = publicHttpsUrl(row?.checkout_url);
  if (!clusterId || !variantId || !title || !url || url.href === checkoutUrl?.href) return null;

  const sellerId = text(row.seller?.id);
  const sellerName = text(row.seller?.name);
  const listingId = text(row.seller_product_id);
  const providerOfferId = text(row.offer_id);
  const retailerDomain = url.hostname;
  const productImages = images(cluster.media);
  const variantImages = images(row.media);
  const amount = row.price?.amount;
  const currency = row.price?.currency;
  const sourceTime = observedAt(row.observed_at, retrievedAt);
  const clusterTime = observedAt(cluster.observed_at, retrievedAt);
  const availability = typeof row.availability?.available === 'boolean' ? row.availability.available : null;
  const shipping = array(row.fulfillment?.methods).filter(method => method?.type === 'shipping');
  const variantSpecs = specifications(row);
  const productSpecs = specifications(cluster);
  const specification = variantSpecs ?? productSpecs;
  const variantDescription = text(row.description?.plain);
  const description = variantDescription ?? text(cluster.description?.plain) ?? '';
  // Shared listings cannot establish a selected option's technical specifications.
  const siblings = array(cluster.variants).filter(other => other !== row);
  const selectedDescription = variantDescription && (!siblings.length ||
    (variantDescription !== text(cluster.description?.plain) && siblings.every(other =>
      variantDescription !== text(other?.description?.plain)))) ? variantDescription : null;
  const features = array(cluster.metadata?.top_features).map(text).filter(Boolean);
  const selectedOptions = array(row.options).flatMap(option => {
    const name = text(option?.name);
    const label = text(option?.label);
    return name && label ? [{ name, label }] : [];
  });
  const conditions = array(row.condition).map(text).filter(Boolean);
  const productRating = rating(cluster.rating);
  const variantRating = rating(row.rating);
  const categories = array(cluster.categories).flatMap(category => {
    const value = text(category?.value);
    return value ? [{ value, taxonomy: text(category.taxonomy) }] : [];
  });
  const category = categories.find(value => value.taxonomy === 'merchant')?.value ?? null;
  // Keep products and exact variants distinct from merchant listings, even when a shop has several offers.
  const identity = JSON.stringify([clusterId, variantId, retailerDomain, sellerId, listingId, providerOfferId]);
  const id = 'shopify:' + createHash('sha256').update(identity).digest('hex');
  const evidence = (value, observed_at, status = 'observed') =>
    ({ status: value == null ? 'unknown' : status, observed_at: value == null ? null : observed_at, retrieved_at: retrievedAt });

  return {
    product_id: id, source: 'shopify', discovery_provider: 'shopify', discovery_only: true,
    checkout_eligible: false, first_party: false, seller_verified: false,
    title, description, category, specifications: specification,
    price_cents: amount, currency, url: row.url, domain: retailerDomain,
    merchant_name: sellerName, image_url: (variantImages[0] ?? productImages[0])?.url ?? null,
    availability: availability === null ? 'unknown' : availability ? 'in stock' : 'out of stock',
    retrieved_at: retrievedAt, observed_at: sourceTime,
    product: { id: clusterId, title: text(cluster.title), brand: text(cluster.brand?.name) ?? text(cluster.brand),
      manufacturer: text(cluster.manufacturer?.name) ?? text(cluster.manufacturer),
      model: text(cluster.model), categories, specifications: productSpecs, images: productImages, rating: productRating, features },
    variant: { id: variantId, title: text(row.title), sku: text(row.sku), options: selectedOptions,
      description: selectedDescription,
      specifications: variantSpecs, requires_components: row.requires?.components === true,
      images: variantImages, rating: variantRating },
    offer: { id, provider_id: providerOfferId, listing_id: listingId, variant_id: variantId,
      retailer_id: retailerDomain, seller_id: sellerId, price: { amount, currency }, url: row.url,
      checkout_url: checkoutUrl ? row.checkout_url : null, available: availability, condition: conditions,
      shipping_estimates: shipping.length ? shipping : null },
    retailer: { id: retailerDomain, domain: retailerDomain, provider_domain: text(row.seller?.domain) },
    seller: { id: sellerId, name: sellerName, verified: false },
    discovery_provenance: {
      brand: evidence(text(cluster.brand?.name) ?? text(cluster.brand), clusterTime),
      model: evidence(text(cluster.model), clusterTime),
      manufacturer: evidence(text(cluster.manufacturer?.name) ?? text(cluster.manufacturer), clusterTime),
      variant_specifications: evidence(variantSpecs, sourceTime),
      product_specifications: evidence(productSpecs, clusterTime),
      variant_rating: evidence(variantRating, sourceTime),
      product_rating: evidence(productRating, clusterTime),
      price: evidence(minorUnits(amount) && currency === 'USD' ? amount : null, sourceTime),
      url: evidence(row.url, sourceTime),
      seller: evidence(sellerId, sourceTime),
      rating: evidence(variantRating ?? productRating, variantRating ? sourceTime : clusterTime),
      availability: evidence(availability, sourceTime),
      shipping: evidence(shipping.length ? shipping : null, sourceTime, 'estimated'),
      description: evidence(description || null, variantDescription ? sourceTime : clusterTime, 'inferred'),
      variant_description: evidence(selectedDescription, sourceTime),
      specifications: evidence(specification, variantSpecs ? sourceTime : clusterTime),
      features: evidence(features.length ? features : null, clusterTime, 'inferred'),
      options: evidence(selectedOptions.length ? selectedOptions : null, sourceTime, 'inferred'),
      condition: evidence(conditions.length ? conditions : null, sourceTime, 'inferred'),
    },
  };
}

export function normalizeShopifyOffers(clusters, { limit, maxPrice, allowedDomains, variantId, retrievedAt }) {
  const offers = new Map();
  const conflicts = new Set();
  for (const cluster of clusters) {
    for (const variant of array(cluster?.variants)) {
      if (variantId && variant?.id !== variantId) continue;
      const candidate = offerFromVariant(cluster, variant, retrievedAt);
      if (!candidate) continue;
      const previous = offers.get(candidate.product_id);
      if (previous && (previous.price_cents !== candidate.price_cents || previous.currency !== candidate.currency)) {
        conflicts.add(candidate.product_id);
      }
      if (!previous) offers.set(candidate.product_id, candidate);
    }
  }
  return [...offers.values()].filter(candidate => !conflicts.has(candidate.product_id)
    && candidate.currency === 'USD' && minorUnits(candidate.price_cents)
    && (maxPrice === null || candidate.price_cents <= maxPrice)
    && candidate.offer.available !== false
    && (!allowedDomains.length || allowedDomains.some(domain => candidate.domain === domain || candidate.domain.endsWith('.' + domain))))
    .slice(0, limit);
}
