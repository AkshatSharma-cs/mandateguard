import { normalizeShopifyOffers, publicHttpsUrl } from '../normalize.js';

import { createShopifyAuth } from './shopify-auth.js';

const endpoint = 'https://catalog.shopify.com/api/ucp/mcp';
const sampleProfile = 'https://shopify.dev/ucp/agent-profiles/examples/2026-08-25/valid-with-capabilities.json';

export function shopifyProfile(settings) {
  const configured = settings.SHOPIFY_UCP_PROFILE_URL;
  const profile = configured || (settings.NODE_ENV === 'development' ? sampleProfile : null);
  const parsed = publicHttpsUrl(profile);
  const documentationHost = /^(?:www\.)?shopify\.dev\.?$/.test(parsed?.hostname ?? '');
  if (!parsed || parsed.hash || (documentationHost && settings.NODE_ENV !== 'development')) {
    throw new Error('Shopify discovery requires a valid application HTTPS profile in SHOPIFY_UCP_PROFILE_URL.');
  }
  return profile;
}

function providerError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function retryDelay(header, now) {
  const value = header?.trim();
  if (value && /^\d+$/.test(value)) {
    const milliseconds = Number(value) * 1000;
    return Number.isSafeInteger(milliseconds) ? milliseconds : 1000;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 1000;
}

export function createShopifySearch({ fetchImpl, settings, timeoutMs = 8000, clock = Date.now }) {
  let retryAt = 0;
  const auth = createShopifyAuth({ fetchImpl, settings, timeoutMs, clock });
  return async function searchShopify(query, { limit = 10, signal, allowedDomains = [],
    maxPriceCents = null, priceComparator = 'LTE', variantId = null } = {}) {
    signal?.throwIfAborted();
    const exactId = typeof variantId === 'string' ? variantId.trim() : '';
    if (variantId != null && !exactId) return [];
    if (!exactId && (typeof query !== 'string' || !query.trim())) return [];
    if (!['LTE', 'LT'].includes(priceComparator)
      || (maxPriceCents !== null && (!Number.isSafeInteger(maxPriceCents) || maxPriceCents < 0))) return [];
    const maxPrice = maxPriceCents === null ? null : maxPriceCents - (priceComparator === 'LT' ? 1 : 0);
    if (maxPrice !== null && maxPrice < 0) return [];

    const now = clock();
    if (now < retryAt) {
      throw providerError('SHOPIFY_RATE_LIMIT', 'Shopify catalog is rate limited.', { retryAt });
    }
    // The anonymous Global Catalog caps search pages at ten.
    const pageSize = Math.min(10, Math.max(1, Math.trunc(Number(limit) || 10)));
    if (!Array.isArray(allowedDomains)
      || allowedDomains.some(domain => typeof domain !== 'string' || !domain.trim())) return [];
    const domains = allowedDomains.map(domain => domain.trim().toLowerCase());
    const filters = {
      available: true,
      ...(maxPrice === null ? {} : { price: { max: maxPrice } }),
      ...(domains.length ? { shops: domains.slice(0, 50) } : {}),
    };
    const catalog = exactId
      ? { id: exactId, filters }
      : { query: query.trim(), filters, pagination: { limit: pageSize } };
    catalog.context = { address_country: 'US', currency: 'USD' };
    const profile = shopifyProfile(settings);
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      let bearer = await auth.token(requestSignal);
      const request = () => fetchImpl(endpoint, {
        method: 'POST', redirect: 'error', signal: requestSignal,
        headers: { 'content-type': 'application/json', accept: 'application/json', ...(bearer ? { authorization: 'Bearer ' + bearer } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: exactId ? 'get_product' : 'search_catalog',
            arguments: { meta: { 'ucp-agent': { profile } }, catalog } } }),
      });
      let response = await request();
      if (response.status === 401 && bearer) {
        bearer = await auth.token(requestSignal, bearer);
        requestSignal.throwIfAborted();
        response = await request();
      }
      requestSignal.throwIfAborted();
      if (response.status === 429) {
        const receivedAt = clock();
        retryAt = Math.max(retryAt, receivedAt + retryDelay(response.headers.get('retry-after'), receivedAt));
        throw providerError('SHOPIFY_RATE_LIMIT', 'Shopify catalog is rate limited.', { retryAt });
      }
      if (!response.ok) {
        throw providerError('SHOPIFY_HTTP', 'Shopify catalog returned an HTTP error.', { status: response.status });
      }
      const body = await response.json().catch(() => null);
      requestSignal.throwIfAborted();
      const payload = body?.result?.structuredContent;
      const clusters = exactId ? (payload?.product ? [payload.product] : null) : payload?.products;
      if (body?.jsonrpc !== '2.0' || body.id !== 1 || body.error || body.result?.isError
        || !payload?.ucp || (payload.ucp.status && payload.ucp.status !== 'success') || !Array.isArray(clusters)) {
        throw providerError('SHOPIFY_RESPONSE', 'Shopify catalog returned an invalid tool response.');
      }
      return normalizeShopifyOffers(clusters, { limit: pageSize, maxPrice, allowedDomains: domains,
        variantId: exactId, retrievedAt: new Date(clock()).toISOString() });
    } catch (error) {
      signal?.throwIfAborted();
      if (timeout.aborted) throw providerError('SHOPIFY_TIMEOUT', 'Shopify catalog request timed out.');
      if (typeof error?.code === 'string' && error.code.startsWith('SHOPIFY_')) throw error;
      throw providerError('SHOPIFY_REQUEST', 'Shopify catalog request failed.');
    }
  };
}
