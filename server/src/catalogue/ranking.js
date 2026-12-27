const weights = { rating: 30, affordability: 25, popularity: 20, preference: 15, delivery: 10 };
const dollars = cents => '$' + (cents / 100).toFixed(2);
const byId = (a, b) => a.offer_id < b.offer_id ? -1 : a.offer_id > b.offer_id ? 1 : 0;

export function adjustedRating(rating, { prior = 4, minimum = 100 } = {}) {
  if (rating?.scale_max !== 5 || !(rating.count > 0)) return null;
  const adjusted = (rating.count * rating.value + minimum * prior) / (rating.count + minimum);
  return Math.max(0, (adjusted - 1) / 4);
}

function shippingCost(item, option) {
  const { price_cents: cents, free_over_cents: threshold } = option;
  if (!Number.isSafeInteger(cents) || cents < 0) return null;
  // A zero quote with a threshold is supported only when the item alone clears it.
  if (cents === 0 && threshold > 0 && item.price_cents <= threshold) return null;
  return cents;
}

function shippingEvidence(item, options = item.shipping_estimates, timingOnly = false) {
  let best = null;
  for (const option of options) {
    if (item.currency && option.currency && item.currency !== option.currency) continue;
    const cents = shippingCost(item, option);
    const days = (Date.parse(option.latest) - Date.parse(item.retrieved_at)) / 86400000;
    if (cents == null && !(days >= 0)) continue;
    const timing = days >= 0 ? 7 / (7 + days) : null;
    const score = timingOnly ? timing : ((cents == null ? 0 : 500 / (500 + cents)) + (timing ?? 0)) / 2;
    if (!best || (timingOnly ? cents < best.cents || (cents === best.cents && (timing ?? 0) > (best.score ?? 0))
      : score > best.score)) best = { score, cents, days };
  }
  return best;
}

function comparableShipping(rows, market) {
  if (!rows.length || market?.country !== 'US' || market.currency !== 'USD') return null;
  // The provider projects US/USD quotes, without a ZIP. Compare the same explicit service across the whole sample.
  const method = option => option.title?.trim().toLowerCase().replace(/\s+/g, ' ');
  const options = rows.map(({ item }) => item.currency === market.currency ? item.shipping_estimates.filter(option => {
    const cents = shippingCost(item, option);
    return method(option) && option.currency === market.currency && cents != null &&
      Number.isSafeInteger(item.price_cents + cents);
  }) : []);
  const shared = [...new Set(options[0].map(method))].filter(name => options.every(list => list.some(option => method(option) === name)));
  const service = ['standard', 'standard shipping'].find(name => shared.includes(name)) ??
    (shared.length === 1 ? shared[0] : null);
  return service && rows.map(({ item }, index) => shippingEvidence(item, options[index].filter(option => method(option) === service), true));
}

function explain(row, sample, mode, itemPriceFallback) {
  const { item, shipping, rating, reviews } = row;
  const reasons = [];
  const tradeoffs = [];
  const lowest = Math.min(...sample.map(r => r.item.price_cents));
  const only = sample.length === 1;
  const summary = only ? 'Only confirmed match' : mode === 'cheapest' ? 'Lowest item price among these results'
    : mode === 'highest_rated' && rating != null ? 'Highest listed rating among these results'
    : mode === 'review_popularity' ? 'Most reviews among these results' : 'Best match among these results';
  if (!only && item.price_cents > lowest) tradeoffs.push('A lower item price is available at ' + dollars(lowest) + '.');
  else reasons.push((only ? 'Item price ' : 'Lowest item price ') + dollars(item.price_cents) + '.');
  if (row.comparisonPrice !== item.price_cents || sample.some(r => r.comparisonPrice !== r.item.price_cents)) {
    const minimum = Math.min(...sample.map(r => r.comparisonPrice));
    if (!only && row.comparisonPrice === minimum) reasons.push(
      'Lowest estimated subtotal among these results: ' + dollars(minimum) + ' before applicable taxes.');
  }
  if (rating != null) reasons.push('Rated ' + rating + '/5' + (reviews == null ? '' : ' from ' + reviews + (reviews === 1 ? ' review' : ' reviews')) + '.');
  else tradeoffs.push('No comparable five-star rating.');
  if (!reviews) tradeoffs.push('Review volume is unconfirmed or zero.');
  if (item.matched_preferences?.length) reasons.push('Meets your preference for ' +
    item.matched_preferences.map(rule => typeof rule.value === 'string' ? rule.value.replaceAll('_', ' ') : rule.field.replaceAll('_', ' ')).join(', ') + '.');
  if (shipping?.cents === 0) reasons.push('Estimated free shipping.');
  else if (shipping?.cents != null) tradeoffs.push(item.currency === 'USD'
    ? dollars(item.price_cents) + ' item price + ' + dollars(shipping.cents) + ' estimated shipping = ' +
      dollars(item.price_cents + shipping.cents) + ' before applicable taxes.'
    : 'Estimated shipping adds ' + dollars(shipping.cents) + '.');
  else tradeoffs.push('Shipping cost is unknown.');
  if (shipping?.days >= 0) reasons.push('Estimated fulfillment within ' + Math.ceil(shipping.days) + ' days.');
  else tradeoffs.push('Fulfillment timing is unknown.');
  if (itemPriceFallback && sample[0] === row) tradeoffs.push(
    'Affordability compares item prices because comparable shipping estimates are incomplete.');
  return { summary: sample[0] === row ? summary : null, reasons, tradeoffs };
}

export function rankOffers(offers, constraints, prior) {
  const { intent, item_price } = constraints;
  const unique = new Map();
  for (const item of offers) {
    if (item.outcome === 'MATCH') unique.set(item.offer_id, item);
  }
  const rows = [...unique.values()].map(item => ({
    item, shipping: shippingEvidence(item),
    rating: item.rating?.scale_max === 5 ? item.rating.value : null,
    reviews: item.rating?.count ?? null,
  }));
  const mode = { item_price: 'cheapest', rating: rows.some(row => row.rating != null) ? 'highest_rated' : 'best_match', value: 'best_value',
    sales: rows.some(row => row.reviews > 0) ? 'review_popularity' : 'best_match' }[intent.sort?.field] ?? 'best_match';
  const balanced = ['best_match', 'best_value'].includes(mode);
  const estimates = balanced ? comparableShipping(rows, constraints.market) : null;
  const itemPriceFallback = balanced && !estimates && rows.length > 1;
  let index = 0;
  for (const row of rows) {
    if (estimates) row.shipping = estimates[index++];
    row.comparisonPrice = row.item.price_cents + (estimates ? row.shipping.cents : 0);
  }
  const prices = rows.map(row => row.comparisonPrice);
  const low = Math.min(...prices);
  // An item budget is a filter on the item price, never a ceiling for estimated subtotals.
  const ceiling = estimates ? Math.max(...prices) : item_price?.max_cents ?? Math.max(...prices);
  const maxReviews = Math.max(0, ...rows.map(r => r.reviews ?? 0));
  for (const row of rows) {
    const { item, reviews, shipping } = row;
    row.components = {
      rating: adjustedRating(item.rating, prior),
      affordability: ceiling > low ? Math.max(0, (ceiling - row.comparisonPrice) / (ceiling - low)) : 1,
      popularity: reviews == null || !maxReviews ? null : Math.log1p(reviews) / Math.log1p(maxReviews),
      preference: intent.preferred.length ? (item.matched_preferences?.length ?? 0) / intent.preferred.length : null,
      delivery: shipping?.score ?? null,
    };
  }
  // One denominator for the sample. Missing individual evidence contributes zero.
  const active = Object.keys(weights).filter(key => rows.some(row => row.components[key] != null));
  const total = active.reduce((sum, key) => sum + weights[key], 0);
  for (const row of rows) {
    row.score = active.reduce((sum, key) => sum + weights[key] * (row.components[key] ?? 0), 0) / total;
    row.primary = mode === 'cheapest' ? -row.item.price_cents : mode === 'highest_rated' ? row.rating ?? -1
      : mode === 'review_popularity' ? row.reviews ?? -1 : 0;
  }
  rows.sort((a, b) => b.primary - a.primary || b.score - a.score || byId(a.item, b.item));
  // Within each explicit sort tier, show one offer per product before additional variants.
  const seen = new Set();
  for (const row of rows) {
    const key = JSON.stringify([row.primary, row.item.product_id]);
    row.repeat = Number(seen.has(key));
    seen.add(key);
  }
  rows.sort((a, b) => b.primary - a.primary || a.repeat - b.repeat);
  const matches = rows.map(row => {
    const { matched_preferences, ...offer } = row.item;
    return { ...offer, ranking: { score: row.score, components: row.components, ...explain(row, rows, mode, itemPriceFallback) } };
  });
  return { mode, matches, recommended_offer_id: matches[0]?.offer_id ?? null };
}
