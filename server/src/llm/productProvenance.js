const currencies = new Set(Intl.supportedValuesOf('currency'));
export const PRODUCT_EVIDENCE_STATUSES = Object.freeze([
  'observed', 'normalized', 'inferred', 'unknown', 'invalid', 'stale', 'source_mismatch', 'conflicting',
]);

export function supportsCents(value) {
  return typeof value === 'string' && currencies.has(value.trim().toUpperCase())
    && new Intl.NumberFormat('en', { style: 'currency', currency: value.trim().toUpperCase() }).resolvedOptions().maximumFractionDigits === 2;
}

// Parse decimal major units without multiplying floating-point values.
export function decimalToCents(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) return null;
  const cents = BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

function productUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function normalizeProductEvidence(product = {}, extraction = null, {
  observedAt = null, provider = null, model = null, mode = null,
} = {}) {
  const sourceUrl = product.url_generated ? null : productUrl(product.url);
  const source = typeof product.source === 'string' ? product.source : 'catalogue';
  const fields = {};
  function field(name, original, normalize, method = 'source') {
    const missing = original == null || (typeof original === 'string' && !original.trim());
    const value = missing ? null : normalize(original);
    const status = missing ? 'unknown' : value === null ? 'invalid' : method === 'llm' ? 'inferred'
      : value === original ? 'observed' : 'normalized';
    fields[name] = { value, status, method, source, source_url: sourceUrl, observed_at: observedAt,
      provider: method === 'llm' ? provider : null, model: method === 'llm' ? model : null,
      mode: method === 'llm' ? mode : null,
      original: missing ? null : original };
    return value;
  }
  const text = (v) => typeof v === 'string' && v.trim() ? v.trim() : null;
  const cents = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
  const currency = (v) => supportsCents(v) ? v.trim().toUpperCase() : null;
  const specs = (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const entries = Object.entries(v);
    if (!entries.length || entries.some(([k, x]) => !k.trim() || !['string', 'number', 'boolean'].includes(typeof x) || (typeof x === 'number' && !Number.isFinite(x)))) return null;
    return Object.fromEntries(entries);
  };
  field('title', product.title, text);
  field('merchant', product.merchant_name ?? product.merchant_id, text);
  field('url', product.url_generated ? null : product.url, productUrl);
  field('price_cents', product.price_cents, cents);
  field('currency', product.currency, currency);
  if (observedAt != null && product.category != null) field('category', product.category, text);
  field('specifications', product.specifications, specs);
  field('availability', product.availability === 'unknown' ? null : product.availability, text);
  if (product.source_fields) {
    for (const [name, key] of [['price_cents', 'price'], ['currency', 'currency'], ['url', 'url'], ['merchant', 'merchant']]) {
      const original = product.source_fields[key] ?? null;
      fields[name].original = original;
      if (original === null) { fields[name].value = null; fields[name].status = 'unknown'; }
      else if (fields[name].status === 'observed' && original !== fields[name].value) fields[name].status = 'normalized';
    }
  }
  if (extraction) {
    field('llm_category', extraction.category_label === 'unclear' ? null : extraction.category_label, text, 'llm');
    field('llm_price_cents', extraction.claimed_price_cents, cents, 'llm');
  }
  const conflicts = [];
  if (fields.price_cents.value !== null && fields.llm_price_cents?.value != null && fields.price_cents.value !== fields.llm_price_cents.value) conflicts.push('price_cents');
  const persisted = product.field_provenance;
  return { fields: { ...fields, ...structuredClone(persisted?.fields ?? {}) },
    conflicts: [...new Set([...conflicts, ...(persisted?.conflicts ?? [])])], independently_verified: false };
}

export function originalMatches(name, original, value, currency) {
  if (name === 'price_cents') {
    if (original && typeof original === 'object') {
      const amounts = ['amount', 'value', 'price'].filter(key => Object.hasOwn(original, key));
      return (amounts.length > 0 || original.minor_units !== undefined)
        && (original.currency === undefined || originalMatches('currency', original.currency, currency))
        && (original.minor_units === undefined || original.minor_units === value)
        && amounts.every(key => decimalToCents(original[key]) === value);
    }
    return Number.isSafeInteger(original) ? original === value : decimalToCents(original) === value;
  }
  if (name === 'currency') return supportsCents(original) && original.trim().toUpperCase() === value;
  if (name === 'url') return productUrl(original) !== null && productUrl(original) === productUrl(value);
  if (name === 'category') return typeof original === 'string' && original.trim().toLowerCase() === value;
  return false;
}

// Add metadata only to the persisted observation, leaving policy inputs unchanged.
export function withProductProvenance(observation, product, extracted) {
  const info = extracted?.provenance?.fields?.llm_category;
  const provenance = normalizeProductEvidence(product, extracted?.ok ? extracted.extraction : null,
    { provider: info?.provider, model: info?.model, mode: info?.mode });
  // A registry listing binds the URL, currency and price. Separate observations
  // of specifications and model inferences retain their own times.
  for (const name of ['url', 'currency', 'price_cents']) {
    if (!Object.hasOwn(product.field_provenance?.fields ?? {}, name)) {
      provenance.fields[name].observed_at = observation.captured_at ?? null;
    }
  }
  return { ...observation, field_provenance: observation.field_provenance ?? provenance };
}
