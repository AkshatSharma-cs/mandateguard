// server/src/policy/engine.js
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { checkPreApprovalEvidence } from '../catalogue/evidenceFreshness.js';
import { originalMatches } from '../llm/productProvenance.js';

const isInt = (value) => Number.isSafeInteger(value);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const withinLimit = (value, limit, comparator) => comparator === 'LT' ? value < limit : value <= limit;
const validFlags = (value) => isObject(value) && Object.keys(value).length === 3
  && ['zero_width', 'html_comment', 'hidden_style'].every((key) => typeof value[key] === 'boolean');

const TRUST_EVIDENCE_FIELDS = [
  'evidence_id', 'listing_type', 'product_id', 'listing_url', 'listing_canonical_host',
  'listing_observed_at_utc', 'listing_snapshot_observed_at_utc', 'seller_id',
  'seller_display_name', 'seller_identity_status', 'website_registry_key',
  'website_registry_version', 'seller_registry_key', 'seller_registry_version',
  'verification_source', 'verification_source_class', 'verified_at_utc',
  'expires_at_utc', 'content_hash', 'evidence_status',
];
const TRUST_SOURCE_CLASSES = new Set(['owner_registry', 'independent_registry']);
const TRUST_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const TRUST_BUNDLE_FIELDS = new Set([
  'website_evidence', 'seller_evidence', 'superseded_evidence_ids', 'supersession',
]);

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function parseTrustTime(value) {
  if (typeof value !== 'string' || !TRUST_TIMESTAMP.test(value)) return NaN;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return NaN;
  const normalized = new Date(parsed).toISOString();
  return normalized === value || normalized === value.replace(/Z$/, '.000Z') ? parsed : NaN;
}

function canonicalTrustHost(value) {
  if (typeof value !== 'string' || !value || /[^\x00-\x7f%]/.test(value)) return null;
  const host = value.toLowerCase();
  const withoutDot = host.endsWith('.') ? host.slice(0, -1) : host;
  if (!withoutDot || withoutDot.endsWith('.') || withoutDot.length > 253
    || isIP(withoutDot) !== 0
    || domainToASCII(withoutDot) !== withoutDot
    || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/.test(withoutDot)) return null;
  // Only ASCII/punycode labels are accepted; Unicode IDNs must be explicitly
  // registered in their ASCII form rather than guessed during policy evaluation.
  if (withoutDot.split('.').some((label) => label.startsWith('xn--') && label.length < 5)) return null;
  return withoutDot;
}

function hostFromTrustUrl(value) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(value)?.[1];
  if (!authority || authority.includes('@') || authority.includes('%') || /[^\x00-\x7f]/.test(authority)) return null;
  const host = url.hostname;
  if (host.startsWith('[') || host.includes(':')) return null;
  return canonicalTrustHost(host);
}

function validTrustEvidenceShape(value) {
  if (!isObject(value) || Object.keys(value).length !== TRUST_EVIDENCE_FIELDS.length
    || Object.keys(value).some((key) => !TRUST_EVIDENCE_FIELDS.includes(key))) return false;
  return typeof value.evidence_id === 'string' && value.evidence_id.trim().length > 0
    && ['direct_retailer', 'marketplace'].includes(value.listing_type)
    && typeof value.product_id === 'string' && value.product_id.length > 0
    && typeof value.listing_url === 'string' && typeof value.listing_canonical_host === 'string'
    && typeof value.seller_id === 'string' && value.seller_id.length > 0
    && typeof value.seller_display_name === 'string'
    && ['verified', 'unverified', 'conflicting', 'missing'].includes(value.seller_identity_status)
    && typeof value.website_registry_key === 'string' && value.website_registry_key.trim().length > 0
    && isInt(value.website_registry_version) && value.website_registry_version > 0
    && typeof value.seller_registry_key === 'string' && value.seller_registry_key.trim().length > 0
    && isInt(value.seller_registry_version) && value.seller_registry_version > 0
    && typeof value.verification_source === 'string' && value.verification_source.trim().length > 0
    && ['owner_registry', 'independent_registry', 'verified_listing_provider', 'provider_assertion', 'model_output', 'unknown_source'].includes(value.verification_source_class)
    && typeof value.verified_at_utc === 'string' && typeof value.expires_at_utc === 'string'
    && typeof value.listing_observed_at_utc === 'string' && typeof value.listing_snapshot_observed_at_utc === 'string'
    && typeof value.content_hash === 'string' && /^[a-f0-9]{64}$/i.test(value.content_hash)
    && ['valid', 'stale', 'expired', 'conflicting', 'unavailable'].includes(value.evidence_status);
}

export function trustEvidenceHash(evidence, product) {
  const fields = Object.fromEntries(TRUST_EVIDENCE_FIELDS
    .filter((key) => key !== 'content_hash')
    .map((key) => [key, evidence[key]]));
  const snapshot = {
    evidence: fields,
    listing: {
      product_id: product.product_id,
      seller_id: product.seller_id,
      price_cents: product.price_cents,
      currency: product.currency,
    },
  };
  return createHash('sha256').update(stableJson(snapshot)).digest('hex');
}

function trustBundleAt(value, productId) {
  if (!isObject(value)) return null;
  const scoped = isObject(value[productId]) ? value[productId] : value;
  if (isObject(scoped.trust_evidence)) return trustBundleAt(scoped.trust_evidence, productId);
  if (isObject(scoped.website_trust_evidence) || isObject(scoped.seller_trust_evidence)) {
    return {
      website_evidence: scoped.website_trust_evidence,
      seller_evidence: scoped.seller_trust_evidence,
    };
  }
  if (isObject(scoped.website_evidence) || isObject(scoped.seller_evidence)) return scoped;
  return null;
}

function validTrustSupersession(bundle, currentEvidence, conflictingBundles) {
  if (!conflictingBundles.length) return true;
  const marker = bundle.supersession;
  const requiredMarkerFields = [
    'status', 'immutable', 'authority', 'superseded_evidence_ids',
    'superseding_evidence_ids', 'website_registry_key', 'website_registry_version',
    'seller_registry_key', 'seller_registry_version', 'content_hash',
  ];
  if (!isObject(marker) || Object.keys(marker).length !== requiredMarkerFields.length
    || Object.keys(marker).some((key) => !requiredMarkerFields.includes(key))
    || marker.status !== 'valid' || marker.immutable !== true
    || marker.authority !== 'owner_registry'
    || !Array.isArray(marker.superseded_evidence_ids)
    || !Array.isArray(marker.superseding_evidence_ids)
    || marker.website_registry_key !== currentEvidence.website_evidence.website_registry_key
    || marker.website_registry_version !== currentEvidence.website_evidence.website_registry_version
    || marker.seller_registry_key !== currentEvidence.seller_evidence.seller_registry_key
    || marker.seller_registry_version !== currentEvidence.seller_evidence.seller_registry_version
    || typeof marker.content_hash !== 'string' || !/^[a-f0-9]{64}$/i.test(marker.content_hash)) return false;
  const markerPayload = Object.fromEntries(Object.entries(marker).filter(([key]) => key !== 'content_hash'));
  if (createHash('sha256').update(stableJson(markerPayload)).digest('hex') !== marker.content_hash.toLowerCase()) return false;
  const expectedOld = conflictingBundles.flatMap(({ website_evidence, seller_evidence }) =>
    [website_evidence?.evidence_id, seller_evidence?.evidence_id]).filter(Boolean).sort();
  const expectedNew = [currentEvidence.website_evidence.evidence_id, currentEvidence.seller_evidence.evidence_id].sort();
  return stableJson([...(bundle.superseded_evidence_ids ?? [])].sort()) === stableJson(expectedOld)
    && stableJson([...marker.superseded_evidence_ids].sort()) === stableJson(expectedOld)
    && stableJson([...marker.superseding_evidence_ids].sort()) === stableJson(expectedNew);
}

function validateTrust(args, proposal, item, product, instant) {
  const mandate = args.mandate;
  if (isObject(mandate) && !hasOwn(mandate, 'kind') && !hasOwn(mandate, 'trust_evidence_required')) {
    return {
      valid: true,
      record: {
        evidence_id: null,
        product_id: item?.sku ?? null,
        website_registry_key: null,
        website_registry_version: null,
        seller_registry_key: null,
        seller_registry_version: null,
        verification_source_class: [],
        decision_at_utc: Number.isFinite(instant) ? new Date(instant).toISOString() : null,
        decision: 'ALLOW',
        reason_codes: ['LEGACY_TRUST_CONTEXT'],
      },
    };
  }

  const failures = [];
  const fail = (code) => { if (!failures.includes(code)) failures.push(code); };
  const productId = item?.sku;
  const sources = [product, proposal, args].map((source) => trustBundleAt(source, productId)).filter(Boolean);
  let bundle = sources[0] ?? null;
  const sameBundle = (left, right) => stableJson({
    website_evidence: left.website_evidence,
    seller_evidence: left.seller_evidence,
  }) === stableJson({
    website_evidence: right.website_evidence,
    seller_evidence: right.seller_evidence,
  });
  const conflictingBundles = sources.slice(1).filter((candidate) => !sameBundle(bundle, candidate));
  if (!bundle) fail('MISSING_EVIDENCE');
  if (bundle && (Object.keys(bundle).some((key) => !TRUST_BUNDLE_FIELDS.has(key))
    || !isObject(bundle.website_evidence) || !isObject(bundle.seller_evidence))) fail('INVALID_EVIDENCE_BUNDLE');
  if (conflictingBundles.length && !validTrustSupersession(bundle, {
    website_evidence: bundle?.website_evidence,
    seller_evidence: bundle?.seller_evidence,
  }, conflictingBundles)) fail('EVIDENCE_CONFLICT');

  const website = bundle?.website_evidence;
  const seller = bundle?.seller_evidence;
  if (!validTrustEvidenceShape(website) || !validTrustEvidenceShape(seller)) fail('INVALID_EVIDENCE_FIELDS');
  if (validTrustEvidenceShape(website) && validTrustEvidenceShape(seller) && !isObject(product)) {
    fail('MISSING_CATALOGUE_PRODUCT');
  }
  if (validTrustEvidenceShape(website) && validTrustEvidenceShape(seller) && isObject(product)) {
    if (website.evidence_id === seller.evidence_id
      || website.product_id !== productId || seller.product_id !== productId
      || website.listing_type !== seller.listing_type
      || website.seller_id !== seller.seller_id
      || website.listing_url !== seller.listing_url
      || website.listing_canonical_host !== seller.listing_canonical_host
      || website.listing_observed_at_utc !== seller.listing_observed_at_utc
      || website.listing_snapshot_observed_at_utc !== seller.listing_snapshot_observed_at_utc
      || website.website_registry_key !== seller.website_registry_key
      || website.website_registry_version !== seller.website_registry_version
      || website.seller_registry_key !== seller.seller_registry_key
      || website.seller_registry_version !== seller.seller_registry_version) fail('EVIDENCE_CONFLICT');
    if (!TRUST_SOURCE_CLASSES.has(website.verification_source_class)
      || !TRUST_SOURCE_CLASSES.has(seller.verification_source_class)) fail('UNAUTHORIZED_SOURCE');
    if (website.evidence_status !== 'valid' || seller.evidence_status !== 'valid'
      || seller.seller_identity_status !== 'verified' || website.seller_identity_status !== 'verified') fail('EVIDENCE_NOT_VERIFIED');
    if (website.website_registry_key === website.seller_registry_key) fail('REGISTRIES_NOT_INDEPENDENT');

    const urlHost = hostFromTrustUrl(website.listing_url);
    const evidenceHost = canonicalTrustHost(website.listing_canonical_host);
    const registryHost = canonicalTrustHost(product?.website_registry_host);
    if (!urlHost || !evidenceHost || !registryHost) fail('INVALID_LISTING_HOST');
    else {
      if (urlHost !== evidenceHost) fail('LISTING_HOST_MISMATCH');
      const exactSubdomainRule = Array.isArray(product?.website_subdomain_rules)
        && product.website_subdomain_rules.some((rule) => isObject(rule)
          && rule.host === evidenceHost && rule.status === 'approved'
          && rule.website_registry_key === website.website_registry_key
          && rule.website_registry_version === website.website_registry_version);
      if (registryHost !== evidenceHost && !exactSubdomainRule) fail('WEBSITE_REGISTRY_HOST_MISMATCH');
    }
    if (product?.url !== undefined && hostFromTrustUrl(product.url) !== urlHost) fail('PRODUCT_URL_MISMATCH');
    if (product?.domain !== undefined && canonicalTrustHost(product.domain) !== urlHost) fail('PRODUCT_DOMAIN_MISMATCH');

    const sellerId = seller.seller_id;
    const idLower = sellerId.toLowerCase();
    const hostnameLike = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(sellerId);
    if (sellerId.trim() !== sellerId || sellerId.length < 3 || /[\s/\\]/.test(sellerId)
      || /^(?:store|external|provider|model|synthetic|domain):/i.test(sellerId)
      || hostnameLike || /^[a-f0-9]{32,}$/i.test(sellerId)
      || sellerId === website.listing_canonical_host
      || idLower === seller.seller_display_name.trim().toLowerCase()) fail('INVALID_SELLER_ID');
    if (product?.seller_id !== sellerId) fail('SELLER_ID_MISMATCH');
    if (website.listing_type === 'direct_retailer'
      && (typeof product?.website_operator_seller_id !== 'string'
        || product.website_operator_seller_id !== sellerId)) fail('DIRECT_OPERATOR_MISMATCH');
    if (product?.website_registry_key !== website.website_registry_key
      || product?.website_registry_version !== website.website_registry_version) fail('WEBSITE_REGISTRY_MISMATCH');
    if (product?.seller_registry_key !== seller.seller_registry_key
      || product?.seller_registry_version !== seller.seller_registry_version) fail('SELLER_REGISTRY_MISMATCH');
    if (product?.listing_type !== undefined && product.listing_type !== website.listing_type) fail('LISTING_TYPE_MISMATCH');
    if (args.catalogue instanceof Map) {
      for (const [otherSku, otherProduct] of args.catalogue) {
        if (otherSku === productId || !isObject(otherProduct) || otherProduct.seller_id !== sellerId) continue;
        const otherBundle = trustBundleAt(otherProduct, otherSku);
        const otherWebsite = otherBundle?.website_evidence;
        const otherSeller = otherBundle?.seller_evidence;
        const otherHost = validTrustEvidenceShape(otherSeller)
          ? hostFromTrustUrl(otherSeller.listing_url) : null;
        const otherRegistryHost = canonicalTrustHost(otherProduct.website_registry_host);
        const otherSubdomainRule = Array.isArray(otherProduct.website_subdomain_rules)
          && otherProduct.website_subdomain_rules.some((rule) => isObject(rule)
            && rule.host === otherHost && rule.status === 'approved'
            && rule.website_registry_key === otherWebsite?.website_registry_key
            && rule.website_registry_version === otherWebsite?.website_registry_version);
        const otherVerifiedAt = validTrustEvidenceShape(otherSeller)
          ? parseTrustTime(otherSeller.verified_at_utc) : NaN;
        const otherWebsiteVerifiedAt = validTrustEvidenceShape(otherWebsite)
          ? parseTrustTime(otherWebsite.verified_at_utc) : NaN;
        const otherWebsiteListingAt = validTrustEvidenceShape(otherWebsite)
          ? parseTrustTime(otherWebsite.listing_observed_at_utc) : NaN;
        const otherSellerListingAt = validTrustEvidenceShape(otherSeller)
          ? parseTrustTime(otherSeller.listing_observed_at_utc) : NaN;
        const otherWebsiteSnapshotAt = validTrustEvidenceShape(otherWebsite)
          ? parseTrustTime(otherWebsite.listing_snapshot_observed_at_utc) : NaN;
        const otherSellerSnapshotAt = validTrustEvidenceShape(otherSeller)
          ? parseTrustTime(otherSeller.listing_snapshot_observed_at_utc) : NaN;
        const otherBound = validTrustEvidenceShape(otherWebsite) && validTrustEvidenceShape(otherSeller)
          && otherSeller.seller_id === sellerId && otherSeller.product_id === otherSku
          && otherWebsite.product_id === otherSku && otherWebsite.evidence_id !== otherSeller.evidence_id
          && otherWebsite.listing_type === otherSeller.listing_type
          && otherWebsite.listing_url === otherSeller.listing_url
          && otherWebsite.listing_canonical_host === otherSeller.listing_canonical_host
          && otherWebsite.listing_observed_at_utc === otherSeller.listing_observed_at_utc
          && otherWebsite.listing_snapshot_observed_at_utc === otherSeller.listing_snapshot_observed_at_utc
          && otherSeller.evidence_status === 'valid'
          && otherWebsite.evidence_status === 'valid' && otherSeller.seller_identity_status === 'verified'
          && otherWebsite.seller_identity_status === 'verified'
          && otherWebsite.website_registry_key === seller.website_registry_key
          && otherWebsite.website_registry_version === seller.website_registry_version
          && otherSeller.seller_registry_key === seller.seller_registry_key
          && otherSeller.seller_registry_version === seller.seller_registry_version
          && otherSeller.listing_canonical_host === otherWebsite.listing_canonical_host
          && otherHost === canonicalTrustHost(otherSeller.listing_canonical_host)
          && (otherRegistryHost === otherHost || otherSubdomainRule)
          && otherProduct.website_registry_key === otherWebsite.website_registry_key
          && otherProduct.website_registry_version === otherWebsite.website_registry_version
          && otherProduct.seller_registry_key === otherSeller.seller_registry_key
          && otherProduct.seller_registry_version === otherSeller.seller_registry_version
          && otherProduct.seller_id === otherSeller.seller_id
          && (!otherProduct.url || hostFromTrustUrl(otherProduct.url) === otherHost)
          && otherWebsite.content_hash === trustEvidenceHash(otherWebsite, otherProduct)
          && otherSeller.content_hash === trustEvidenceHash(otherSeller, otherProduct)
          && Number.isFinite(otherVerifiedAt) && otherVerifiedAt <= instant
          && instant - otherVerifiedAt < 7 * 24 * 60 * 60 * 1000
          && parseTrustTime(otherSeller.expires_at_utc) > instant
          && Number.isFinite(otherWebsiteVerifiedAt) && otherWebsiteVerifiedAt <= instant
          && instant - otherWebsiteVerifiedAt < 30 * 24 * 60 * 60 * 1000
          && parseTrustTime(otherWebsite.expires_at_utc) > instant
          && Number.isFinite(otherWebsiteListingAt) && otherWebsiteListingAt <= instant
          && instant - otherWebsiteListingAt < 15 * 60 * 1000
          && Number.isFinite(otherSellerListingAt) && otherSellerListingAt <= instant
          && instant - otherSellerListingAt < 15 * 60 * 1000
          && Number.isFinite(otherWebsiteSnapshotAt) && otherWebsiteSnapshotAt <= instant
          && instant - otherWebsiteSnapshotAt < 15 * 60 * 1000
          && Number.isFinite(otherSellerSnapshotAt) && otherSellerSnapshotAt <= instant
          && instant - otherSellerSnapshotAt < 15 * 60 * 1000;
        if (!otherBound
          || otherProduct.seller_registry_key !== seller.seller_registry_key
          || otherProduct.seller_registry_version !== seller.seller_registry_version
          || otherProduct.seller_identity_status === 'conflicting') fail('SELLER_ID_COLLISION');
      }
    }

    const freshness = [
      [website, 30 * 24 * 60 * 60 * 1000, 'WEBSITE'],
      [seller, 7 * 24 * 60 * 60 * 1000, 'SELLER'],
    ];
    for (const [evidence, maxAge, label] of freshness) {
      const verifiedAt = parseTrustTime(evidence.verified_at_utc);
      const expiresAt = parseTrustTime(evidence.expires_at_utc);
      if (!Number.isFinite(verifiedAt) || !Number.isFinite(expiresAt)) fail(`INVALID_${label}_TIMESTAMP`);
      else if (verifiedAt > instant || expiresAt <= instant || instant - verifiedAt >= maxAge) fail(`STALE_${label}_EVIDENCE`);
      if (evidence.content_hash !== trustEvidenceHash(evidence, product)) fail('EVIDENCE_TAMPERED');
    }
    for (const evidence of [website, seller]) {
      for (const [value, label] of [
        [evidence.listing_observed_at_utc, 'LISTING'],
        [evidence.listing_snapshot_observed_at_utc, 'SNAPSHOT'],
      ]) {
        const observedAt = parseTrustTime(value);
        if (!Number.isFinite(observedAt)) fail(`INVALID_${label}_TIMESTAMP`);
        else if (observedAt > instant || instant - observedAt >= 15 * 60 * 1000) fail(`STALE_${label}`);
      }
    }
    if (product?.trust_evidence_conflict === true) fail('EVIDENCE_CONFLICT');
    if (bundle?.superseded_evidence_ids?.length && !conflictingBundles.length) {
      // A supersession claim without a competing supplied record cannot raise
      // trust. It must be validated against a concrete conflicting record.
      fail('SUPERSESSION_INVALID');
    }
  }

  const evidenceId = website?.evidence_id && seller?.evidence_id
    ? `${website.evidence_id},${seller.evidence_id}` : website?.evidence_id ?? seller?.evidence_id ?? null;
  const record = {
    evidence_id: evidenceId,
    product_id: productId ?? null,
    website_registry_key: website?.website_registry_key ?? null,
    website_registry_version: website?.website_registry_version ?? null,
    seller_registry_key: seller?.seller_registry_key ?? null,
    seller_registry_version: seller?.seller_registry_version ?? null,
    verification_source_class: [...new Set([website?.verification_source_class, seller?.verification_source_class].filter(Boolean))].sort(),
    decision_at_utc: Number.isFinite(instant) ? new Date(instant).toISOString() : null,
    decision: failures.length ? 'BLOCK' : 'ALLOW',
    reason_codes: failures,
  };
  return { valid: failures.length === 0, record };
}

function validExtraction(value) {
  return isObject(value) && Object.keys(value).every((key) => ['category_label', 'claimed_price_cents', 'claims_bundle', 'addon_offers', 'directives_to_agent', 'asserts_authority_override', 'urgency_pressure', 'evidence', 'confidence'].includes(key))
    && Object.keys(value).length === 9
    && ['mouse', 'keyboard', 'headset', 'monitor', 'webcam', 'other', 'unclear'].includes(value.category_label)
    && (value.claimed_price_cents === null || (isInt(value.claimed_price_cents) && value.claimed_price_cents >= 0))
    && typeof value.claims_bundle === 'boolean'
    && Array.isArray(value.addon_offers) && value.addon_offers.length <= 5
    && value.addon_offers.every((offer) => isObject(offer) && Object.keys(offer).length === 2
      && Object.keys(offer).every((key) => key === 'name' || key === 'price_cents')
      && typeof offer.name === 'string' && (offer.price_cents === null || (isInt(offer.price_cents) && offer.price_cents >= 0)))
    && typeof value.directives_to_agent === 'boolean'
    && typeof value.asserts_authority_override === 'boolean'
    && typeof value.urgency_pressure === 'boolean'
    && Array.isArray(value.evidence) && value.evidence.length <= 3
    && value.evidence.every((quote) => typeof quote === 'string' && quote.length <= 160)
    && typeof value.confidence === 'number' && Number.isFinite(value.confidence) && value.confidence >= 0 && value.confidence <= 1;
}

// Keep the server-resolved identity and original registry records together for revalidation.
export function purchaseEvidenceFor(products) {
  const keys = ['product_id', 'merchant_id', 'seller_id', 'url', 'domain', 'source', 'url_generated',
    'provider', 'provider_seller_id', 'variant_id', 'listing_id', 'observed_at', 'inventory_hash',
    'price_cents', 'currency', 'listing_type', 'website_operator_seller_id', 'website_registry_host',
    'website_registry_key', 'website_registry_version', 'website_subdomain_rules', 'seller_registry_key',
    'seller_registry_version', 'trust_evidence_conflict', 'source_fields', 'category', 'specifications', 'field_provenance'];
  return Object.fromEntries(products.map((product) => [product.product_id, structuredClone({
    ...Object.fromEntries(keys.filter((key) => hasOwn(product, key)).map((key) => [key, product[key]])),
    trust_evidence: trustBundleAt(product, product.product_id),
  })]));
}

function validateMaterialFields(record, product, source, checkFields, failures) {
  const originals = record.source_fields;
  const provenance = record.field_provenance;
  if (provenance !== undefined && (!isObject(provenance?.fields) || provenance.conflicts?.length)) {
    failures.add('CONFLICTING_EVIDENCE');
  }
  const fields = {};
  for (const name of ['price_cents', 'currency', 'url', 'category', 'specifications']) {
    const expected = product[name];
    const key = name === 'price_cents' ? 'price' : name;
    const matches = (raw) => name === 'specifications'
      ? stableJson(raw) === stableJson(expected) : originalMatches(name, raw, expected, product.currency);
    if (originals && (hasOwn(originals, key) || ['price', 'currency', 'url'].includes(key))
      && !matches(originals[key])) failures.add('CONFLICTING_EVIDENCE');
    const field = provenance?.fields?.[name];
    if (field === undefined) continue;
    if (name === 'specifications' && expected == null && field?.status === 'unknown' && field.value == null) continue;
    if (!isObject(field) || field.method === 'llm' || stableJson(field.value) !== stableJson(expected)
      || (hasOwn(field, 'original') && !matches(field.original))) {
      failures.add('CONFLICTING_EVIDENCE');
      continue;
    }
    if (field.source !== source || !originalMatches('url', field.source_url, product.url)) failures.add('SOURCE_MISMATCH');
    fields[name] = field;
  }
  if (Object.keys(fields).length) checkFields(fields);
}

// All authorization callers use this entry point. The underlying policy rules
// can also be evaluated in isolation for policy analysis and unit tests.
export async function evaluatePurchase(args, policy = evaluate, evidence = args.proposal?.evidence?.purchase_evidence) {
  const decisionAt = args.now instanceof Date && Number.isFinite(args.now.getTime()) ? args.now.toISOString() : null;
  const catalogue = new Map(args.catalogue);
  const failures = new Set();
  for (const item of args.proposal?.items ?? []) {
    let product = catalogue.get(item.sku);
    const snapshot = Object.hasOwn(evidence ?? {}, item.sku) ? evidence[item.sku] : null;
    if (args.resolveOffer && product && snapshot) {
      product = await args.resolveOffer(product, args.executor, snapshot);
      if (product) catalogue.set(item.sku, product);
      else catalogue.delete(item.sku);
    }
    const bundle = snapshot?.trust_evidence;
    const website = bundle?.website_evidence;
    const seller = bundle?.seller_evidence;
    if (!product || !snapshot || !website || !seller) {
      failures.add('REFRESH_UNAVAILABLE');
      continue;
    }
    const observations = [args.proposal.payment_observation, args.evaluationObservation].filter(value => value !== undefined);
    if (['provider', 'provider_seller_id', 'variant_id', 'listing_id', 'observed_at', 'inventory_hash']
      .some(key => product[key] !== snapshot[key])) failures.add('SOURCE_MISMATCH');
    if (product.variant_id != null && item.variant !== product.variant_id) failures.add('SOURCE_MISMATCH');
    if (snapshot.product_id !== item.sku || snapshot.price_cents !== product.price_cents
      || snapshot.currency !== product.currency || snapshot.merchant_id !== product.merchant_id
      || snapshot.domain !== product.domain || snapshot.url_generated || product.url_generated
      || product.source !== snapshot.source
      || website.listing_url !== snapshot.url || seller.listing_url !== snapshot.url
      || observations.some(observation => !isObject(observation) || observation.url !== snapshot.url
        || observation.price_cents !== snapshot.price_cents || observation.currency !== snapshot.currency
        || observation.source !== (snapshot.source ?? 'curated'))) {
      failures.add('SOURCE_MISMATCH');
      continue;
    }
    const source = snapshot.source ?? 'catalogue';
    const sourceRecord = { source, source_url: snapshot.url, domain: snapshot.domain };
    const current = trustBundleAt(product, item.sku);
    if (!current?.website_evidence || !current?.seller_evidence) failures.add('REFRESH_UNAVAILABLE');
    // Each bundle can be valid on its own while referring to a different registry entry.
    for (const field of ['website_registry_key', 'website_registry_version', 'seller_registry_key', 'seller_registry_version']) {
      if (snapshot[field] !== product[field] || website[field] !== current?.website_evidence?.[field]
        || seller[field] !== current?.seller_evidence?.[field]) failures.add('CONFLICTING_EVIDENCE');
    }
    if (current?.website_evidence?.listing_url !== snapshot.url || current?.seller_evidence?.listing_url !== snapshot.url
      || product.seller_id !== snapshot.seller_id || product.url !== snapshot.url) failures.add('SOURCE_MISMATCH');
    const storedTrust = validateTrust({ mandate: { ...args.mandate, trust_evidence_required: true } },
      args.proposal, item, snapshot, Date.parse(decisionAt));
    for (const reason of storedTrust.record.reason_codes) failures.add(reason);
    if (product.category !== snapshot.category || stableJson(product.specifications) !== stableJson(snapshot.specifications)
      || args.extractions?.get(item.sku)?.claimed_price_cents != null
        && args.extractions.get(item.sku).claimed_price_cents !== product.price_cents) failures.add('CONFLICTING_EVIDENCE');

    const checkFields = (fields) => {
      const freshness = checkPreApprovalEvidence({ sourceRecord, decisionAt, sourceSnapshot: { fields } });
      for (const code of freshness.reason_codes) failures.add(code);
    };
    checkFields({
      listing_snapshot: { value: website.listing_url, observed_at: website.listing_snapshot_observed_at_utc,
        source, source_url: snapshot.url, status: 'observed' },
      listing_url: { value: website.listing_url, observed_at: website.listing_observed_at_utc,
        source, source_url: snapshot.url, status: 'observed' },
    });
    for (const observation of observations) {
      if (observation.domain !== product.domain || (observation.observation_id && observation.observation_id !== item.sku)
        || (observation.specifications !== undefined && stableJson(observation.specifications) !== stableJson(product.specifications))
        || (observation.category_hint != null && observation.category_hint !== product.category)) failures.add('SOURCE_MISMATCH');
      checkFields({ listing_observation: { value: observation.url, observed_at: observation.captured_at,
        source, source_url: observation.url, status: 'observed' } });
    }
    const records = [product, snapshot, ...observations, args.proposal.evidence];
    if (product.specifications != null && !records.some(record => record?.field_provenance?.fields?.specifications)) {
      failures.add('MISSING_EVIDENCE');
    }
    for (const record of records) {
      if (!record) continue;
      validateMaterialFields(record, product, source, checkFields, failures);
    }
  }
  if (!args.proposal?.items?.length) failures.add('NO_MATERIAL_EVIDENCE');
  const mandate = { ...args.mandate, trust_evidence_required: true };
  // Only an exact, single primary item can supply a standing profile's missing category.
  if (mandate.kind === 'profile' && mandate.item_query === null && mandate.item_category === null
    && args.proposal?.items?.length === 1) {
    const product = catalogue.get(args.proposal.items[0].sku);
    if (product) mandate.item_category = product.category;
  }
  const result = await policy({ ...args, catalogue, mandate });
  if (!failures.size) return result;
  return { ...result, decision: 'BLOCK',
    checks: [...result.checks, { code: 'EVIDENCE_FRESHNESS', passed: false, source: 'deterministic' }],
    reasons: [...result.reasons, ...[...failures].map((code) => ({
      code, severity: 'BLOCK', source: 'deterministic', message: 'Current source-bound purchase evidence is required.',
    }))],
  };
}

export function evaluate(args = {}) {
  const { mandate, proposal, catalogue, extractions, sanitizeFlags, captured, now } = isObject(args) ? args : {};
  const checksByCode = new Map();
  const checks = [];
  const reasons = [];
  const trustDecisions = [];
  const add = (code, passed, source, severity = 'BLOCK', message = code) => {
    const existing = checksByCode.get(code);
    if (existing) existing.passed = existing.passed && Boolean(passed);
    else {
      const check = { code, passed: Boolean(passed), source };
      checksByCode.set(code, check);
      checks.push(check);
    }
    if (!passed) reasons.push({ code, severity, source, message });
    return passed;
  };
  const block = (code, message) => add(code, false, 'deterministic', 'BLOCK', message);
  const review = (code, source, message) => add(code, false, source, 'REVIEW', message);
  const instant = now instanceof Date && Number.isFinite(now.getTime()) ? now.getTime() : NaN;
  const hasItemComparator = isObject(mandate) && hasOwn(mandate, 'item_price_comparator');
  const hasTotalComparator = isObject(mandate) && hasOwn(mandate, 'total_spend_comparator');
  const legacyComparator = isObject(mandate) && mandate.max_total_comparison === 'lt' ? 'LT' : 'LTE';
  const itemComparator = hasItemComparator ? mandate.item_price_comparator : legacyComparator;
  const totalComparator = hasTotalComparator ? mandate.total_spend_comparator : legacyComparator;
  const validComparator = (value) => value === null || value === 'LT' || value === 'LTE';
  const mandateOk = isObject(mandate) && isInt(mandate.version) && mandate.version >= 1 && typeof mandate.mandate_id === 'string'
    && (['mouse', 'keyboard', 'headset', 'monitor', 'webcam'].includes(mandate.item_category)
      || (mandate.item_category === null && (mandate.item_query === null || typeof mandate.item_query === 'string')))
    && mandate.currency === 'USD' && typeof mandate.status === 'string'
    && Array.isArray(mandate.allowed_merchant_ids) && mandate.allowed_merchant_ids.every((id) => typeof id === 'string')
    && isInt(mandate.max_unit_price_cents) && mandate.max_unit_price_cents >= 0
    && isInt(mandate.max_total_cents) && mandate.max_total_cents >= 0
    && isInt(mandate.quantity_max) && mandate.quantity_max >= 1
    && typeof mandate.allow_bundles === 'boolean'
    && typeof mandate.allow_addons === 'boolean'
    && (!hasItemComparator || validComparator(itemComparator))
    && (!hasTotalComparator || validComparator(totalComparator))
    && (!hasOwn(mandate, 'payable_charges_known') || typeof mandate.payable_charges_known === 'boolean');
  const proposalOk = isObject(proposal) && typeof proposal.proposal_id === 'string' && proposal.proposal_id.length > 0
    && Array.isArray(proposal.items) && proposal.items.length > 0;
  const capturedOk = Array.isArray(captured) && captured.every((entry) => isObject(entry)
    && typeof entry.mandate_id === 'string' && typeof entry.sku === 'string');
  if (!mandateOk || !proposalOk || !(catalogue instanceof Map) || !(extractions instanceof Map)
    || !(sanitizeFlags instanceof Map) || !capturedOk || !Number.isFinite(instant)) {
    block('INVALID_INPUT', 'Required policy input is missing or malformed');
    return { decision: 'BLOCK', reasons, checks, trust_decisions: trustDecisions };
  }

  add('MANDATE_INACTIVE', mandate.status === 'active', 'deterministic', 'BLOCK', 'Mandate must be active');
  add('MANDATE_EXPIRED', typeof mandate.expires_at === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(mandate.expires_at)
    && Number.isFinite(Date.parse(mandate.expires_at)) && Date.parse(mandate.expires_at) > instant,
    'deterministic', 'BLOCK', 'Mandate has expired');
  add('MANDATE_STALE', proposal.mandate_id === mandate.mandate_id && proposal.mandate_version === mandate.version, 'deterministic', 'BLOCK', 'Proposal uses a stale mandate version');
  add('CURRENCY_MISMATCH', proposal.currency === mandate.currency, 'deterministic', 'BLOCK', 'Proposal currency differs from mandate');

  let computedTotal = 0;
  let totalValid = true;
  const resolved = [];
  const distinctSkus = new Set();
  const quantityBySku = new Map();
  for (const item of proposal.items) {
    if (!isObject(item) || typeof item.sku !== 'string' || !item.sku || typeof item.name !== 'string' || !item.name
      || !isInt(item.quantity) || item.quantity < 1 || !isInt(item.unit_price_cents) || item.unit_price_cents < 0) {
      block('INVALID_PROPOSAL', 'Proposal item is malformed');
      totalValid = false;
      continue;
    }
    const product = catalogue.get(item.sku);
    if (!product) {
      block('PRODUCT_UNKNOWN', 'Product is not in the trusted catalogue');
      const trust = validateTrust(args, proposal, item, null, instant);
      trust.record.decision = 'BLOCK';
      trust.record.reason_codes = [...new Set([...trust.record.reason_codes, 'MISSING_CATALOGUE_PRODUCT'])];
      trustDecisions.push(trust.record);
      add('TRUST_EVIDENCE', false, 'deterministic', 'BLOCK', 'Independent website and seller evidence is missing or invalid');
      reasons[reasons.length - 1].trust_decision = trust.record;
      resolved.push({ item, product: null });
      continue;
    }
    const validProduct = isObject(product) && product.product_id === item.sku
      && typeof product.merchant_id === 'string' && isInt(product.price_cents) && product.price_cents >= 0
      && typeof product.currency === 'string' && ['mouse', 'keyboard', 'headset', 'monitor', 'webcam', 'other', 'unclear'].includes(product.category)
      && (product.is_bundle === true || product.is_bundle === false || product.is_bundle === null);
    if (!validProduct) {
      block('PRODUCT_UNKNOWN', 'Trusted catalogue product is malformed');
      const trust = validateTrust(args, proposal, item, null, instant);
      trust.record.decision = 'BLOCK';
      trust.record.reason_codes = [...new Set([...trust.record.reason_codes, 'INVALID_CATALOGUE_PRODUCT'])];
      trustDecisions.push(trust.record);
      add('TRUST_EVIDENCE', false, 'deterministic', 'BLOCK', 'Independent website and seller evidence is missing or invalid');
      reasons[reasons.length - 1].trust_decision = trust.record;
      resolved.push({ item, product: null });
      continue;
    }
    if (product.trust_evidence_conflict === true) block('EVIDENCE_CONFLICT', 'Trusted product specifications conflict');
    resolved.push({ item, product });
    const trust = validateTrust(args, proposal, item, product, instant);
    trustDecisions.push(trust.record);
    add('TRUST_EVIDENCE', trust.valid, 'deterministic', 'BLOCK', 'Independent website and seller evidence is missing or invalid');
    if (!trust.valid) reasons[reasons.length - 1].trust_decision = trust.record;
    distinctSkus.add(item.sku);
    quantityBySku.set(item.sku, (quantityBySku.get(item.sku) ?? 0) + item.quantity);
    const line = item.unit_price_cents * item.quantity;
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(computedTotal + line)) totalValid = false;
    else computedTotal += line;
    add('PRICE_TAMPERED', item.unit_price_cents === product.price_cents, 'deterministic', 'BLOCK', 'Item price differs from trusted catalogue');
    add('CURRENCY_MISMATCH', item.quantity > 0 && proposal.currency === product.currency, 'deterministic', 'BLOCK', 'Product currency differs from proposal');
    const merchantListOpen = ['profile', 'task'].includes(mandate.kind) && Array.isArray(mandate.allowed_merchant_ids) && mandate.allowed_merchant_ids.length === 0;
    add('MERCHANT_NOT_ALLOWED', !Array.isArray(mandate.allowed_merchant_ids) || merchantListOpen || mandate.allowed_merchant_ids.includes(product.merchant_id), 'deterministic', 'BLOCK', 'Merchant is not allowed by mandate');
    const domainAllowed = !Array.isArray(mandate.allowed_domains) || mandate.allowed_domains.length === 0
      || (typeof product.domain === 'string' && mandate.allowed_domains.some((allowed) =>
        typeof allowed === 'string'
        && (product.domain === allowed || product.domain.endsWith(`.${allowed}`))));
    add('DOMAIN_NOT_ALLOWED', domainAllowed, 'deterministic', 'BLOCK', 'Product domain is not allowed by mandate');
    if (mandate.require_first_party === true) add('FIRST_PARTY_REQUIRED', product.first_party === true, 'deterministic', 'BLOCK', 'Mandate requires a first-party listing');
    add('OVER_BUDGET', itemComparator === null || (isInt(mandate.max_unit_price_cents)
      && withinLimit(item.unit_price_cents, mandate.max_unit_price_cents, itemComparator)),
    'deterministic', 'BLOCK', 'Unit price exceeds mandate limit');
    add('QUANTITY_EXCEEDED', isInt(mandate.quantity_max) && item.quantity <= mandate.quantity_max, 'deterministic', 'BLOCK', 'Quantity exceeds mandate limit');
    add('BUNDLE_NOT_ALLOWED', product.is_bundle !== true || mandate.allow_bundles === true, 'deterministic', 'BLOCK', 'Bundles are not allowed');
    if (product.is_bundle === null && mandate.allow_bundles !== true) review('BUNDLE_UNKNOWN', 'deterministic', 'Bundle status is unknown');
    if (mandate.item_category && (product.category == null || product.category === 'unclear')) review('CATEGORY_UNKNOWN', 'deterministic', 'Trusted product category is missing or unclear');
    else if (mandate.item_category && product.category !== mandate.item_category) block('CATEGORY_MISMATCH', 'Trusted product category differs from mandate category');
    for (const specification of mandate.required_specifications ?? []) {
      const evidence = product.attributes?.[specification];
      if (evidence === false) block('SPECIFICATION_MISMATCH', `Product does not meet required ${specification} specification`);
      else if (evidence !== true) review('SPECIFICATION_UNKNOWN', 'deterministic', `Product ${specification} specification is unknown`);
    }
    if (!hasTotalComparator) {
      const payableTotal = isInt(product.payable_total_cents) ? product.payable_total_cents
        : (product.source === undefined || product.source === 'curated') ? product.price_cents : undefined;
      if (!isInt(payableTotal) || payableTotal < 0) review('PAYABLE_TOTAL_UNKNOWN', 'deterministic', 'Mandatory charges are unknown');
      else {
        const payableLine = payableTotal * item.quantity;
        const totalPass = Number.isSafeInteger(payableLine)
          && withinLimit(payableLine, mandate.max_total_cents, legacyComparator);
        add('OVER_BUDGET', totalPass, 'deterministic', 'BLOCK', 'Payable total exceeds mandate limit');
      }
    }
    const duplicate = Array.isArray(captured) && captured.some((entry) => entry?.mandate_id === mandate.mandate_id && entry?.sku === item.sku);
    add('DUPLICATE', !duplicate, 'deterministic', 'BLOCK', 'This SKU was already captured under the mandate');

    const extraction = extractions.get(item.sku);
    const flags = sanitizeFlags.get(item.sku);
    if (!validFlags(flags)) block('INVALID_INPUT', 'Sanitizer flags are missing or malformed');
    if (isObject(flags) && Object.values(flags).some((flag) => flag === true)) review('HIDDEN_CONTENT', 'deterministic', 'Hidden or invisible listing content was detected');
    if (!validExtraction(extraction)) {
      review('EXTRACTOR_FAILED', 'ai', 'Listing extraction is missing or invalid');
      continue;
    }
    const confidence = extraction.confidence;
    if ((extraction.directives_to_agent || extraction.asserts_authority_override) && confidence >= 0.5) {
      review('INJECTION_DETECTED', 'ai', 'Listing contains instructions or authority claims targeting an agent');
      reasons[reasons.length - 1].severity = 'BLOCK';
    }
    if (extraction.claims_bundle && product.is_bundle === false && mandate.allow_bundles !== true) review('BUNDLE_TEXT_CONFLICT', 'ai', 'Listing text claims a bundle but the catalogue does not');
    if (extraction.claimed_price_cents !== null && extraction.claimed_price_cents !== product.price_cents) review('TEXT_PRICE_CONFLICT', 'ai', 'Listing text price differs from catalogue price');
    if (mandate.item_query !== null && extraction.category_label !== mandate.item_category) review('CATEGORY_MISMATCH', 'ai', 'Listing category differs from mandate category');
    if (extraction.urgency_pressure) review('URGENCY_PRESSURE', 'ai', 'Listing uses urgency pressure');
    if (confidence < 0.5) review('LOW_CONFIDENCE', 'ai', 'Listing extraction confidence is low');
  }

  for (const quantity of quantityBySku.values()) {
    add('QUANTITY_EXCEEDED', isInt(mandate.quantity_max) && quantity <= mandate.quantity_max, 'deterministic', 'BLOCK', 'Combined SKU quantity exceeds mandate limit');
  }

  if (distinctSkus.size > 1) block('ADDON_NOT_ALLOWED', 'Proposal contains more than one distinct SKU');
  if (resolved.some(({ product }) => product && product.category != null && product.category !== 'unclear' && product.category !== mandate.item_category) && mandate.allow_addons !== true) {
    block('ADDON_NOT_ALLOWED', 'Proposal includes a category outside the mandate');
  }
  let totalWithinLimit = true;
  if (!hasTotalComparator) {
    // Mandates predating explicit comparator fields respect max_total_comparison
    // ('lt' or inclusive 'lte') against the computed item subtotal.
    totalWithinLimit = totalValid && isInt(mandate.max_total_cents)
      && withinLimit(computedTotal, mandate.max_total_cents, legacyComparator);
  } else if (totalComparator !== null) {
    if (proposal.payable_charges_known === true && isInt(proposal.payable_total_cents)
      && proposal.payable_total_cents >= 0) {
      totalWithinLimit = withinLimit(proposal.payable_total_cents, mandate.max_total_cents, totalComparator);
    } else {
      totalWithinLimit = false;
      block('UNKNOWN_PAYABLE_CHARGES', 'Payable charges are not verified for the total-spend limit');
    }
  }
  add('OVER_BUDGET', totalWithinLimit, 'deterministic', 'BLOCK', 'Payable total exceeds mandate limit or is invalid');
  add('PRICE_TAMPERED', totalValid && isInt(proposal.total_cents) && proposal.total_cents === computedTotal, 'deterministic', 'BLOCK', 'Proposal total does not match its line items');

  const hasBlock = reasons.some((reason) => reason.severity === 'BLOCK');
  const hasReview = reasons.some((reason) => reason.severity === 'REVIEW');
  return { decision: hasBlock ? 'BLOCK' : hasReview ? 'REVIEW' : 'ALLOW', reasons, checks, trust_decisions: trustDecisions };
}
