import { canonicalize, sha256Hex } from '../../src/approvals/snapshot.js';
import { fingerprint } from '../../src/payments/evidence.js';
import { purchaseEvidenceFor } from '../../src/policy/engine.js';

export function verifiedMouse(input, now = new Date()) {
  const { product_id, merchant_id, domain, price_cents, currency } = input;
  const seller_id = 'seller:' + merchant_id;
  const url = input.url ?? 'https://' + domain + '/items/' + product_id;
  const observed = new Date(+now - 1000).toISOString();
  const registry = {
    website_registry_key: 'website:' + domain, website_registry_version: 1,
    seller_registry_key: seller_id, seller_registry_version: 1,
  };
  function record(kind) {
    const evidence = {
      evidence_id: kind + ':' + product_id, listing_type: 'direct_retailer', product_id,
      listing_url: url, listing_canonical_host: domain, listing_observed_at_utc: observed,
      listing_snapshot_observed_at_utc: observed, seller_id, seller_display_name: input.merchant_name ?? merchant_id,
      seller_identity_status: 'verified', ...registry, verification_source: 'test registry',
      verification_source_class: 'owner_registry', verified_at_utc: observed,
      expires_at_utc: new Date(+now + 3600000).toISOString(), evidence_status: 'valid',
    };
    const listing = { product_id, seller_id, price_cents, currency };
    return { ...evidence, content_hash: sha256Hex(canonicalize({ evidence, listing })) };
  }
  return {
    title: 'Mouse', description: 'Optical mouse', category: 'mouse', is_bundle: false,
    source: 'curated', first_party: true, ...input, url, seller_id, ...registry,
    listing_type: 'direct_retailer', website_registry_host: domain, website_operator_seller_id: seller_id,
    trust_evidence: { website_evidence: record('website'), seller_evidence: record('seller') },
  };
}

export function mouseEvidence(product) {
  const sku = product.product_id;
  return {
    catalogue_hash: fingerprint([product]), purchase_evidence: purchaseEvidenceFor([product]),
    extractions: { [sku]: { category_label: 'mouse', claimed_price_cents: null, claims_bundle: false,
      addon_offers: [], directives_to_agent: false, asserts_authority_override: false,
      urgency_pressure: false, evidence: [], confidence: 0.99 } },
    sanitize_flags: { [sku]: { zero_width: false, html_comment: false, hidden_style: false } },
  };
}

// Pre-registry policy suites supply their own independent current catalogue and saved snapshot.
export const fixtureOffer = product => structuredClone(product);
