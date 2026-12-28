import { db } from '../db.js';
import { inventory } from '../catalogue/demo.js';
import { canonicalize, sha256Hex } from '../approvals/snapshot.js';
import { normalizeProductEvidence } from '../llm/productProvenance.js';
import { trustEvidenceHash } from './engine.js';

const exact = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const hash = value => sha256Hex(canonicalize(value));

// Only server catalogue adapters feed this boundary. Page claims have no registry lookup.
export async function resolveOffer(input, executor = db, saved) {
  if (!input || input.url_generated || input.discovery_only) return null;
  const demo = input.source === 'curated' && input.provider === 'mg_demo';
  let product;
  if (demo) {
    const row = inventory().find(item => item.product_id === input.product_id);
    if (!row || input.availability !== row.availability || row.availability !== 'in stock' || row.variant_id !== input.variant_id
      || row.url !== input.url || row.price_cents !== input.price_cents || row.domain !== input.domain
      || row.merchant_id !== input.merchant_id || row.currency !== input.currency
      || row.category !== input.category || row.listing_id !== input.listing_id
      || row.provider_seller_id !== input.provider_seller_id) return null;
    product = { ...row, inventory_hash: hash(row), observed_at: saved ? saved.observed_at : new Date().toISOString() };
  } else {
    if (input.source !== 'channel3' || input.provider !== input.source
      || input.provider_seller_id !== input.merchant_id || input.domain?.endsWith('.localhost')) return null;
    product = { ...input };
  }
  const { product_id, provider, provider_seller_id, domain, observed_at, listing_id, variant_id } = product;
  if (![product_id, provider_seller_id, domain, observed_at, listing_id, variant_id].every(exact)
    || !Number.isFinite(Date.parse(observed_at))) return null;
  let url;
  try { url = new URL(product.url); } catch { return null; }
  if (url.hostname !== domain || url.username || url.password || url.href !== product.url
    || (!demo && (url.protocol !== 'https:' || url.port))) return null;
  // In an approval transaction take shared locks in the repository's seller/site order.
  // Resolve in a subsequent statement so a completed competing write is visible.
  if (saved && !executor.pool) {
    for (const kind of ['seller', 'website']) {
      const key = saved[kind + '_registry_key'];
      if (!exact(key)) return null;
      await executor.query('SELECT pg_advisory_xact_lock_shared(hashtext($1))', ['registry:' + kind + ':' + key]);
    }
  }
  const { rows } = await executor.query(`SELECT * FROM registry_runtime
    WHERE scope=$1 AND host=$2 AND provider=$3 AND provider_seller_id=$4`,
  [demo ? 'demo' : 'external', domain, provider, provider_seller_id]);
  if (rows.length !== 1) return null;
  const row = rows[0];
  const at = Date.now();
  if (Date.parse(observed_at) > at || at - Date.parse(observed_at) >= 15 * 60_000
    || row.website_review_at.getTime() <= at || row.seller_review_at.getTime() <= at) return null;
  if (demo) {
    const enrolledInventoryHash = sha256Hex(JSON.stringify(inventory()));
    if (row.website_hash !== enrolledInventoryHash || row.seller_hash !== enrolledInventoryHash) return null;
  }
  if (demo && (row.seller_id !== 'demo:store' || row.listing_type !== 'direct_retailer')) return null;
  if (product.seller_id != null && product.seller_id !== row.seller_id) return null;
  const { website_registry_key, website_registry_version, seller_registry_key, seller_registry_version,
    listing_type, seller_id } = row;
  const identity = { website_registry_key, website_registry_version, seller_registry_key, seller_registry_version,
    listing_type, seller_id };
  Object.assign(product, identity, { website_registry_host: domain, website_operator_seller_id: row.operator_id,
    first_party: row.operator_id === seller_id });
  const binding = hash([provider, provider_seller_id, listing_id, variant_id, product.category, product.inventory_hash ?? null]);
  function record(kind) {
    const evidence = { ...identity, product_id, evidence_id: kind + ':' + binding,
      listing_canonical_host: domain, listing_url: product.url, seller_identity_status: 'verified',
      seller_display_name: product.merchant_name, listing_observed_at_utc: observed_at,
      listing_snapshot_observed_at_utc: observed_at, evidence_status: 'valid',
      verified_at_utc: row[kind + '_verified_at'].toISOString(), expires_at_utc: row[kind + '_review_at'].toISOString(),
      verification_source_class: row[kind + '_source_class'], verification_source: 'registry:' + row[kind + '_hash'] };
    return { ...evidence, content_hash: trustEvidenceHash(evidence, product) };
  }
  product.trust_evidence = { website_evidence: record('website'), seller_evidence: record('seller') };
  if (saved && hash(saved.trust_evidence ?? null) !== hash(product.trust_evidence)) return null;
  product.field_provenance = normalizeProductEvidence(product, null, { observedAt: observed_at });
  return product;
}

export async function observe(product, resolve, executor) {
  return await resolve(product, executor) ?? { ...product, trust_evidence: null };
}

export function handoffOnly(proposal) {
  return proposal.handoff_only === true || proposal.checkout_mode === 'handoff' || proposal.payment_mode === 'sandbox_simulation'
    || ['channel3', 'shopify', 'page'].includes(proposal.payment_observation?.source)
    || Object.values(proposal.evidence?.purchase_evidence ?? {}).some(p => p?.source && p.source !== 'curated')
    || !!proposal.sandbox_demo_payment || !!proposal.evidence?.marketplace_snapshot;
}
