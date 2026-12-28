import { readFileSync } from 'node:fs';
import config from '../config.js';
import { sanitize } from '../llm/sanitize.js';

export const demoMerchant = { merchant_id: 'demo:store', name: 'MandateGuard Demo Store (Sandbox only)' };

function protectedAttributes(specifications = {}) {
  const connection = typeof specifications.connectivity === 'string' ? specifications.connectivity.trim().toLowerCase() : '';
  const construction = typeof specifications.construction === 'string' ? specifications.construction.trim().toLowerCase() : '';
  const switchType = typeof specifications.switch_type === 'string' ? specifications.switch_type.trim().toLowerCase() : '';
  const attributes = {};
  if (specifications.wireless === true || /^(?:bluetooth|wi-?fi|2\.4\s*ghz(?: wireless)?|wireless)$/.test(connection)) attributes.wireless = true;
  else if (specifications.wireless === false || /^(?:usb(?:-?[ac])?|wired|hdmi|displayport|ethernet)$/.test(connection)) attributes.wireless = false;
  if (construction === 'mechanical' || String(specifications.keyboard_type ?? '').toLowerCase() === 'mechanical') attributes.mechanical = true;
  else if (construction === 'membrane' || String(specifications.keyboard_type ?? '').toLowerCase() === 'membrane') attributes.mechanical = false;
  if (/^red(?:\s|$)/.test(switchType)) attributes.red_switch = true;
  else if (switchType) attributes.red_switch = false;
  if (typeof specifications.refresh_rate === 'number' && Number.isFinite(specifications.refresh_rate)) {
    attributes.refresh_144hz = specifications.refresh_rate === 144;
  }
  return attributes;
}

export function hasSpecificationConflict(specifications = {}) {
  const connection = typeof specifications.connectivity === 'string' ? specifications.connectivity.trim().toLowerCase() : '';
  const explicitWireless = typeof specifications.wireless === 'boolean' ? specifications.wireless : null;
  const connectionWireless = /^(?:bluetooth|wi-?fi|2\.4\s*ghz(?: wireless)?|wireless)$/.test(connection);
  const connectionWired = /^(?:usb(?:-?[ac])?|wired|hdmi|displayport|ethernet)$/.test(connection);
  const construction = String(specifications.construction ?? '').trim().toLowerCase();
  const keyboardType = String(specifications.keyboard_type ?? '').trim().toLowerCase();
  return Boolean((explicitWireless !== null && ((connectionWireless && !explicitWireless) || (connectionWired && explicitWireless)))
    || (construction && keyboardType && ['mechanical', 'membrane'].includes(construction)
      && ['mechanical', 'membrane'].includes(keyboardType) && construction !== keyboardType));
}

// A new read is an observation. Rechecking a proposal never moves its observation time.
export function inventory() {
  return JSON.parse(readFileSync(new URL('./demo-inventory.json', import.meta.url), 'utf8')).map(row => {
    const product_id = 'demo-' + row.category;
    return { ...row, attributes: protectedAttributes(row.specifications), trust_evidence_conflict: hasSpecificationConflict(row.specifications),
      shipping_cents: 0, tax_cents: 0, product_id, listing_id: product_id, source: 'curated', provider: 'mg_demo',
      merchant_id: demoMerchant.merchant_id, merchant_name: demoMerchant.name, provider_seller_id: 'controlled-store',
      title: 'Demo · ' + row.title, description: row.title + ' (' + row.variant_id + '). Sandbox only.',
      availability: row.in_stock === true ? 'in stock' : 'out of stock', first_party: true, is_bundle: false, currency: 'USD',
      domain: new URL(config.APP_BASE_URL).hostname, url: new URL('/demo-store/' + product_id + '.html', config.APP_BASE_URL).href };
  });
}

export function demoExtraction(product) {
  if (product?.provider !== 'mg_demo' || product.source !== 'curated' || !product.trust_evidence) return null;
  const { flags } = sanitize(product.title + ' ' + product.description);
  return { ok: true, flags, extraction: { category_label: product.category,
    claimed_price_cents: product.price_cents, claims_bundle: product.is_bundle, addon_offers: [],
    directives_to_agent: false, asserts_authority_override: false, urgency_pressure: false,
    evidence: [], confidence: 1 } };
}

// The controlled store ships nothing and explicitly charges no shipping or tax.
export function demoTerms(product) {
  if (product?.provider !== 'mg_demo' || product.source !== 'curated') return {};
  const row = inventory().find(p => p.product_id === product.product_id);
  if (!row?.in_stock || row.variant_id !== product.variant_id || product.merchant_id !== row.merchant_id
    || product.price_cents !== row.price_cents || product.currency !== row.currency) return {};
  return { sandbox_only: true, shipping_cents: row.shipping_cents, tax_cents: row.tax_cents,
    payable_charges_known: true, payable_total_cents: row.price_cents + row.shipping_cents + row.tax_cents };
}

export function enrolled(p) {
  const line = p?.items?.[0];
  const product = p?.evidence?.purchase_evidence?.[line?.sku];
  const terms = demoTerms(product);
  return terms.sandbox_only === true && p.items.length === 1 && line.quantity === 1 &&
    p.merchant_id === demoMerchant.merchant_id && p.currency === product.currency &&
    p.checkout_mode === 'gateway' && p.payment_mode === 'store_checkout' && !p.simulated &&
    line.sku === product.product_id && line.variant === product.variant_id &&
    line.unit_price_cents === product.price_cents && p.total_cents === terms.payable_total_cents &&
    Object.entries(terms).every(([key, value]) => p[key] === value);
}
