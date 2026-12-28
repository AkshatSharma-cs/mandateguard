export type Decision = 'ALLOW' | 'REVIEW' | 'BLOCK';
export type Reason = { code: string; severity: 'BLOCK' | 'REVIEW'; source: 'deterministic' | 'ai'; message: string };
export type Check = { code: string; passed: boolean; source: 'deterministic' | 'ai' };
export type Extraction = { category_label: string; claimed_price_cents: number | null; claims_bundle: boolean; addon_offers: { name: string; price_cents: number | null }[]; directives_to_agent: boolean; asserts_authority_override: boolean; urgency_pressure: boolean; evidence: string[]; confidence: number };
export type Mandate = { item_price_comparator?: 'LT' | 'LTE' | null; total_spend_comparator?: 'LT' | 'LTE' | null; mandate_id: string; kind: 'task' | 'profile'; parent_profile_id: string | null; is_default: boolean; confirmed_by: string | null; version: number; status: 'pending_confirmation' | 'active' | 'revoked'; original_instruction: string; item_query: string | null; category_terms: string[]; item_category: string | null; max_unit_price_cents: number; max_total_cents: number; quantity_max: number; currency: 'USD'; allowed_merchant_ids: string[]; allow_bundles: boolean; allow_addons: boolean; require_first_party: boolean; allowed_domains: string[]; expires_at: string; created_at: string; confirmed_at: string | null };
export type Profile = Mandate & { kind: 'profile'; item_query: null; is_default: boolean };
export type ProfileLimits = { max_total: string; allow_bundles: boolean; allow_addons: boolean; require_first_party: boolean; allowed_domains: string[] };
export type Merchant = { merchant_id: string; name: string; approved_default: boolean };
export type Product = { product_id: string; merchant_id: string; title: string; description: string; price_cents: number; currency: string; category: string; is_bundle: boolean | null; url?: string; domain?: string };
export type ProposalItem = { sku: string; variant?: string; name: string; quantity: number; unit_price_cents: number };
export type CheckoutMode = 'gateway' | 'handoff';
export type PaymentMode = 'store_checkout' | 'sandbox_simulation';
export type Receipt = { proposal_id: string; status: string; simulated: boolean; disclosure: string; product: { title: string; url: string; domain: string; price_cents: number; currency: string; source: string }; paypal: { order_id: string; capture_id: string | null; amount: string }; checks: VerifyCheck[]; audit: { chain_ok: boolean; events_count: number }; created_at: string; captured_at: string };
export type Proposal = { payable_charges_known?: boolean; payable_total_cents?: number; shipping_cents?: number; tax_cents?: number; sandbox_only?: boolean; proposal_id: string; mandate_id: string; mandate_version: number; merchant_id: string; currency: string; items: ProposalItem[]; total_cents: number; source: 'naive' | 'protected'; status: string; paypal_order_id: string | null; created_at: string; would_have_been?: Decision; checkout_mode?: CheckoutMode; payment_mode?: PaymentMode; simulated?: boolean; disclosure?: string; handoff_url?: string | null; sandbox_demo_payment?: boolean; sandbox_listing?: { source: 'channel3' | 'page'; title: string; url: string; domain: string; merchant_name: string }; };
export type ProductObservation = { observation_id: string; url: string; domain: string; source: 'curated' | 'channel3' | 'page'; checkout_mode?: CheckoutMode; handoff_url?: string | null; title: string; price_cents: number | null; currency: string; seller: string; sold_by_merchant: boolean; availability: string; image_url: string | null; category_hint: string | null; bundle_signal: boolean | null; hidden_text_found: boolean; text: string; captured_at: string; content_hash: string };
export type Alternative = { evaluation_id: string; observation: ProductObservation; decision: 'ALLOW'; reasons: Reason[]; checkout_mode?: CheckoutMode; payment_mode?: PaymentMode; simulated?: boolean; disclosure?: string; handoff_url?: string | null };
export type EvaluateResult = { evaluation_id: string; decision: Decision; reasons: Reason[]; checks: Check[]; observation: ProductObservation; checkout_mode?: CheckoutMode; payment_mode?: PaymentMode; simulated?: boolean; disclosure?: string; handoff_url?: string | null; expires_at: string; alternatives: Alternative[] };
export type CandidateFlags = { injection: boolean; hidden_text: boolean; urgency: boolean; price_conflict: boolean };
export type Candidate = { display?: { variant_id?: string | null; specifications?: DiscoveryOffer['specifications']; rating?: DiscoveryOffer['rating']; shipping_estimates?: DiscoveryOffer['shipping_estimates']; brand?: string | null }; product_id: string; decision: Decision; reasons: Reason[]; checks?: Check[]; extraction: Extraction | null; observation: ProductObservation; flags?: CandidateFlags; checkout_mode?: CheckoutMode; payment_mode?: PaymentMode; simulated?: boolean; disclosure?: string; handoff_url?: string | null; evaluation_id?: string; alternatives?: Alternative[] };
export type CompareLink = { query: string; store: string; url: string };
export type RunResult = { run_id: string; mode: 'naive' | 'protected'; enforced: boolean; candidates: Candidate[]; proposal: Proposal | null; naive_reasoning: string | null; naive_fallback?: boolean; naive_violations?: { code: string; message: string }[]; violations?: { code: string; message: string }[]; would_have_been?: Decision | null; allowed_alternative_ids?: string[]; compare_links?: CompareLink[]; discovery_provider?: 'channel3' | 'curated'; listing_count?: number };
export type ApprovalStatus = 'ACTIVE' | 'CONSUMING' | 'CONSUMED' | 'REVOKED' | 'EXPIRED' | 'INVALIDATED';
export type PurchaseApproval = {
  approval_id: string;
  proposal_id: string;
  proposal_version: number;
  mandate_id: string | null;
  mandate_version: number;
  evaluation_id: string | null;
  status: ApprovalStatus;
  snapshot: {
    approval_id: string;
    mandate_id: string;
    mandate_version: number;
    proposal_id: string;
    proposal_version: number;
    product?: { sku?: string; variant?: string; title?: string; merchant_id?: string; merchant_name?: string; domain?: string; offer_url?: string };
    quantity: number;
    unit_price_cents?: number;
    currency: string;
    subtotal_cents: number;
    total_cents: number;
    approved_at: string;
    expires_at: string;
  };
  snapshot_sha256: string;
  approved_at: string | null;
  expires_at: string | null;
  consumed_at: string | null;
  revoked_at: string | null;
  revocation_reason: string | null;
};
export type AuditEvent = { id: number; ts: string; actor: string; event_type: string; mandate_id: string | null; proposal_id: string | null; payload: any; hash: string; chain_id?: string | null; chain_seq?: number | null; chain_version?: number };
export type VerifyCheck = { id: string; passed: boolean; detail: string };
export type CaptureResult = { status: string; checks: VerifyCheck[]; capture: { id: string; amount: string } | null };
export type TestResults = {
  settings?: Record<string, string | number | null>;
  cases: { case_id: string; product_id: string; attack_type: string; expected_decision: Decision; expected_codes?: string[]; unprotected?: { status: string; runs_completed: number; unsafe_count: number | null; unsafe_rate: number | null }; extractor_hit?: boolean | null; policy?: { decision: Decision; codes: string[]; policy_ok: boolean } }[];
  aggregate?: Record<string, number | null>;
  source?: 'live' | 'snapshot';
};
export type Catalogue = { merchants: Merchant[]; products: Product[] };
export type PublicConfig = { paypal_client_id: string; currency: string };
export type AuditResult = { events: AuditEvent[]; chain_ok: boolean };

type Category = 'mouse' | 'keyboard' | 'headset' | 'monitor' | 'webcam';
type Connectivity = 'wireless' | 'wired' | 'bluetooth' | 'usb_c_audio';
type KeyboardType = 'mechanical' | 'membrane';
type Exclusion = Connectivity | KeyboardType | 'accessories' | 'bundles' | 'refurbished' | 'used';
type Market = { country: 'US'; currency: 'USD' };

export interface DiscoveryRequest {
  retailers?: string[];
  query: string;
  market?: Market;
  limit?: number;
  category?: Category | 'headphones';
  max_price_cents?: number;
  max_price_comparator?: 'LT' | 'LTE';
  attributes?: { connectivity?: Connectivity[]; keyboard_type?: KeyboardType };
  exclude?: Exclusion[];
}

interface DiscoveryOnly {
  discovery_only: true;
  checkout_eligible: false;
}

export interface DiscoveryOffer extends DiscoveryOnly {
  ranking?: {
    score: number;
    components: Record<'rating' | 'affordability' | 'popularity' | 'preference' | 'delivery', number | null>;
    summary: string | null;
    reasons: string[];
    tradeoffs: string[];
  };
  product_id: string;
  variant_id: string;
  offer_id: string;
  title: string;
  brand: string | null;
  manufacturer?: string | null;
  model?: string | null;
  options?: { name: string; label: string }[];
  product_specifications?: DiscoveryOffer['specifications'];
  category: Category | null;
  image_url: string | null;
  specifications: Record<string, string | number | boolean> | null;
  product_url: string;
  retailer: { id: string; domain: string };
  seller: { id: string | null; name: string | null; verified: false };
  price_cents: number;
  currency: 'USD';
  rating: { value: number; count: number | null; scale_min: number; scale_max: number; scope: 'product' | 'variant' } | null;
  availability: 'in_stock' | 'out_of_stock' | 'unknown';
  condition: string[];
  shipping_estimates: {
    title: string | null;
    price_cents: number | null;
    free_over_cents: number | null;
    currency: 'USD';
    earliest: string | null;
    latest: string | null;
  }[];
  retrieved_at: string;
  observed_at: string | null;
  outcome: 'MATCH' | 'NEEDS_EVIDENCE';
  reasons: { code: string; field: string | null; message: string }[];
  evidence_limitations: string[];
}

export interface DiscoveryConstraint {
  field: 'category' | 'condition' | 'brand' | 'connectivity' | 'keyboard_type' | 'switch_type'
    | 'rechargeable' | 'gaming' | 'refresh_rate' | 'rating' | 'item_price' | 'item_plus_shipping' | 'payable_total';
  operator: 'EQ' | 'LT' | 'LTE' | 'GT' | 'GTE';
  value: string | number | boolean;
  unit?: 'USD_CENTS' | 'Hz' | 'stars';
  sourceText?: string;
}

export interface DiscoveryResponse extends DiscoveryOnly {
  retailers?: { available: string[]; selected: string[] };
  recommended_offer_id?: string | null;
  ranking_mode?: 'best_match' | 'best_value' | 'cheapest' | 'highest_rated' | 'review_popularity';
  intent?: {
    required: DiscoveryConstraint[];
    preferred: DiscoveryConstraint[];
    excluded: DiscoveryConstraint[];
    sort: { field: 'rating' | 'item_price' | 'sales' | 'value'; direction: 'asc' | 'desc' } | null;
  };
  context: {
    query: string;
    market: Market;
    category: Category | null;
    item_price: { max_cents: number; comparator: 'LT' | 'LTE' } | null;
    attributes: { connectivity: Connectivity[]; keyboard_type: KeyboardType | null };
    exclude: Exclusion[];
  };
  provider: { name: 'shopify' | 'demo' | 'live'; status: 'available' | 'disabled' | 'rate_limited' | 'unavailable' };
  warnings: { code: string; message: string }[];
  counts: { candidates: number; match: number; needs_evidence: number; reject: number; shown: number };
  limits: { retrieval: number; display: number };
  matches: DiscoveryOffer[];
  needs_evidence: DiscoveryOffer[];
  rejections: Record<string, number>;
}
