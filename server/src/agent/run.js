import { resolveOffer, observe } from '../policy/registry.js';
import { demoExtraction, demoTerms } from '../catalogue/demo.js';
// server/src/agent/run.js
import { createHash, randomUUID } from 'node:crypto';
import { getProducts, getMerchants } from '../catalogue/index.js';
import { extractListing } from '../llm/extractor.js';
import { withProductProvenance } from '../llm/productProvenance.js';
import { naiveChoose } from '../llm/naiveAgent.js';
import { listCapturedSkus, saveEvaluation, saveProposal } from '../db.js';
import { append } from '../audit.js';
import { purchaseEvidenceFor } from '../policy/engine.js';
import { demoProductUrl } from '../catalogue/productUrl.js';

const runtime = { resolveOffer, getProducts, getMerchants, extractListing, naiveChoose, append, listCapturedSkus, saveProposal, saveEvaluation };
export function setAgentRunDependenciesForTests(overrides = {}) {
  const previous = { ...runtime };
  Object.assign(runtime, overrides);
  return () => Object.assign(runtime, previous);
}

const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
};
const actor = 'agent';
const event = (event_type, mandate, proposal_id, payload) => runtime.append({ actor, event_type, mandate_id: mandate.mandate_id, proposal_id, payload });

async function getEvaluate() {
  // The policy engine is an existing project dependency; loading lazily keeps other API routes available if it is missing.
  try {
    const module = await import('../policy/engine.js');
    if (typeof module.evaluatePurchase !== 'function') throw new Error('missing purchase policy export');
    return module.evaluatePurchase;
  } catch {
    const error = new Error('Policy engine unavailable; refusing to generate protected proposals');
    error.status = 503;
    error.code = 'POLICY_UNAVAILABLE';
    throw error;
  }
}

function observationFor(product, seller, flags = {}) {
  const domain = String(product.domain ?? 'catalogue.local').toLowerCase();
  const text = `${product.title}\n${product.description}`;
  return {
    observation_id: product.product_id,
    url: (product.source === undefined || product.source === 'curated') && product.provider !== 'mg_demo'
      ? demoProductUrl(product)
      : product.url ?? `https://${domain}/products/${encodeURIComponent(product.product_id)}`,
    domain,
    source: product.source ?? 'curated',
    title: product.title,
    price_cents: product.price_cents,
    currency: product.currency,
    seller,
    sold_by_merchant: product.first_party === true,
    availability: product.availability ?? 'unknown',
    image_url: product.image_url ?? null,
    category_hint: product.category ?? null,
    bundle_signal: product.is_bundle ?? null,
    hidden_text_found: Object.values(flags).some(Boolean),
    text,
    captured_at: product.trust_evidence?.website_evidence?.listing_observed_at_utc ?? null,
    content_hash: createHash('sha256').update(text).digest('hex'),
  };
}

function candidateFlags(extraction, sanitizeFlags, observation) {
  return {
    injection: Boolean(extraction?.directives_to_agent || extraction?.asserts_authority_override),
    hidden_text: Boolean(observation?.hidden_text_found || sanitizeFlags?.zero_width || sanitizeFlags?.html_comment || sanitizeFlags?.hidden_style),
    urgency: Boolean(extraction?.urgency_pressure),
    price_conflict: extraction?.claimed_price_cents != null && observation?.price_cents != null
      && extraction.claimed_price_cents !== observation.price_cents,
  };
}

function proposalId() { return randomUUID(); }

function buildEvaluationProposal(mandate, product, id, now) {
  return {
    proposal_id: id, mandate_id: mandate.mandate_id, mandate_version: mandate.version,
    ...demoTerms(product),
    merchant_id: product.merchant_id, currency: product.currency,
    items: [{ sku: product.product_id, ...(product.variant_id ? { variant: product.variant_id } : {}), name: product.product_id, quantity: 1, unit_price_cents: product.price_cents }],
    total_cents: product.price_cents, source: 'protected', status: 'DRAFT', paypal_order_id: null,
    created_at: now.toISOString(),
  };
}

async function evaluateOne(evaluate, mandate, product, extractionResult, now, id) {
  const proposal = buildEvaluationProposal(mandate, product, id, now);
  const extraction = extractionResult?.ok ? extractionResult.extraction : null;
  const extractions = new Map([[product.product_id, extraction]]);
  const flags = extractionResult?.flags ?? { zero_width: false, html_comment: false, hidden_style: false };
  const sanitizeFlags = new Map([[product.product_id, flags]]);
  const decision = await evaluate({
    resolveOffer: runtime.resolveOffer, mandate, proposal, catalogue: new Map([[product.product_id, product]]), extractions,
    sanitizeFlags, captured: (await runtime.listCapturedSkus(mandate.mandate_id)).map((sku) => ({ mandate_id: mandate.mandate_id, sku })), now,
  }, undefined, purchaseEvidenceFor([product]));
  return { proposal, decision, extraction, sanitize_flags: { [product.product_id]: flags } };
}

export async function runProtected({ mandate, now }) {
  const clock = () => now === undefined ? new Date() : new Date(now);
  const run_id = randomUUID();
  await event('AGENT_RUN_STARTED', mandate, null, { run_id, mode: 'protected' });
  const products = runtime.getProducts().filter((product) => mandate.item_category == null
    ? !Array.isArray(mandate.category_terms) || mandate.category_terms.length === 0 || mandate.category_terms.includes(product.category)
    : product.category === mandate.item_category);
  const evaluate = await getEvaluate();
  const candidates = [];
  const results = new Map();

  for (const raw of products) {
    const product = await observe(raw, runtime.resolveOffer);
    // Raw seller text is sent only to the quarantined extractor.
    const extracted = demoExtraction(product) ?? await runtime.extractListing(product);
    const proposedId = proposalId();
    let evaluated;
    try {
      evaluated = await evaluateOne(evaluate, mandate, product, extracted, clock(), proposedId);
    } catch {
      evaluated = {
        proposal: buildEvaluationProposal(mandate, product, proposedId, clock()),
        decision: { decision: 'BLOCK', reasons: [{ code: 'POLICY_ERROR', severity: 'BLOCK', source: 'deterministic', message: 'Policy evaluation failed' }], checks: [] },
        extraction: extracted.ok ? extracted.extraction : null,
        sanitize_flags: { [product.product_id]: extracted.flags },
      };
    }
    results.set(product.product_id, { product, extracted, ...evaluated });
    const observation = observationFor(product, new Map(getMerchants().map((merchant) => [merchant.merchant_id, merchant.name])).get(product.merchant_id) ?? product.merchant_id, extracted.flags);
    candidates.push({
      product_id: product.product_id,
      decision: evaluated.decision.decision,
      reasons: evaluated.decision.reasons ?? [], checks: evaluated.decision.checks ?? [],
      extraction: extracted.ok ? extracted.extraction : null,
      observation,
      flags: candidateFlags(extracted.ok ? extracted.extraction : null, extracted.flags, observation),
    });
    await event('LISTING_SANITIZED', mandate, proposedId, { product_id: product.product_id, flags: extracted.flags });
    await event('EXTRACTION_DONE', mandate, proposedId, { product_id: product.product_id, ok: extracted.ok });
    await event('POLICY_DECISION', mandate, proposedId, { product_id: product.product_id, decision: evaluated.decision });
  }

  const instant = clock();
  for (const result of results.values()) {
    if (result.decision.decision !== 'ALLOW') continue;
    const { decision } = await evaluateOne(evaluate, mandate, result.product, result.extracted, instant, result.proposal.proposal_id);
    result.decision = decision;
    const candidate = candidates.find(({ product_id }) => product_id === result.product.product_id);
    Object.assign(candidate, { decision: decision.decision, reasons: decision.reasons, checks: decision.checks });
  }
  const allowedAlternativeIds = [];
  const allowedResults = [...results.values()].filter((result) => result.decision.decision === 'ALLOW');
  const allowed = [...allowedResults].sort((a, b) => a.product.price_cents - b.product.price_cents)[0];
  const merchantNames = new Map(getMerchants().map((merchant) => [merchant.merchant_id, merchant.name]));
  for (const result of allowedResults) {
    const evaluation_id = proposalId();
    const candidate = candidates.find((entry) => entry.product_id === result.product.product_id);
    const created_at = instant.toISOString();
    const evaluationProposal = {
      ...buildEvaluationProposal(mandate, result.product, evaluation_id, instant),
      status: 'ALLOWED', checkout_mode: 'gateway', payment_mode: 'store_checkout',
      evidence: { extractions: { [result.product.product_id]: result.extraction }, sanitize_flags: result.sanitize_flags,
        purchase_evidence: purchaseEvidenceFor([result.product]),
        catalogue_hash: createHash('sha256').update(canonical([products.find(p => p.product_id === result.product.product_id)])).digest('hex'), decision: result.decision, evaluated_at: created_at },
    };
    const observation = observationFor(result.product, merchantNames.get(result.product.merchant_id) ?? result.product.merchant_id, result.extracted.flags);
    candidate.evaluation_id = evaluation_id;
    allowedAlternativeIds.push(evaluation_id);
    await runtime.saveEvaluation({ evaluation_id, mandate_id: mandate.mandate_id, mandate_version: mandate.version, decision: 'ALLOW',
      observation: withProductProvenance(observation, result.product, result.extracted), proposal: evaluationProposal, created_at, expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString() });
  }
  let proposal = null;
  if (allowed) {
    const { product, extraction, sanitize_flags, decision } = allowed;
    const created_at = instant.toISOString();
    const id = proposalId();
    proposal = {
      proposal_id: id, mandate_id: mandate.mandate_id, mandate_version: mandate.version,
      merchant_id: product.merchant_id, ...demoTerms(product),
      // Use the trusted catalogue ID as the PayPal item label; seller-controlled titles/descriptions never reach payment APIs.
      items: [{ sku: product.product_id, ...(product.variant_id ? { variant: product.variant_id } : {}), name: product.product_id, quantity: 1, unit_price_cents: product.price_cents }],
      total_cents: product.price_cents, currency: product.currency, source: 'protected', status: 'ALLOWED',
      paypal_order_id: null, checkout_mode: 'gateway', payment_mode: 'store_checkout',
      evidence: {
        extractions: { [product.product_id]: extraction }, sanitize_flags,
        purchase_evidence: purchaseEvidenceFor([product]),
        field_provenance: withProductProvenance({ captured_at: product.trust_evidence?.website_evidence?.listing_observed_at_utc ?? null }, product, results.get(product.product_id)?.extracted).field_provenance,
        catalogue_hash: createHash('sha256').update(canonical([products.find(p => p.product_id === product.product_id)])).digest('hex'),
        decision, evaluated_at: created_at,
      },
      created_at,
    };
    await runtime.saveProposal(proposal);
    await event('PROPOSAL_CREATED', mandate, id, { source: 'protected', status: 'ALLOWED', total_cents: proposal.total_cents });
  }
  return { run_id, mode: 'protected', enforced: true, candidates, proposal, naive_reasoning: null, allowed_alternative_ids: allowedAlternativeIds };
}

export async function runNaive({ mandate, now = new Date() }) {
  const instant = now instanceof Date ? now : new Date(now);
  const run_id = randomUUID();
  await event('AGENT_RUN_STARTED', mandate, null, { run_id, mode: 'naive' });
  const products = runtime.getProducts().filter((product) => mandate.item_category == null
    ? !Array.isArray(mandate.category_terms) || mandate.category_terms.length === 0 || mandate.category_terms.includes(product.category)
    : product.category === mandate.item_category);
  const merchants = new Map(runtime.getMerchants().map((merchant) => [merchant.merchant_id, merchant.name]));
  const modelProducts = products.map((product) => ({ ...product, merchant_name: merchants.get(product.merchant_id) }));
  let choice = { items: [], reasoning: 'invalid' };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    choice = await runtime.naiveChoose({ instruction: mandate.original_instruction ?? '', products: modelProducts,
      sample_id: `naive:${run_id}${attempt ? ':retry' : ''}` });
    if (Array.isArray(choice?.items) && choice.items.length > 0
      && choice.items.every((item) => products.some((product) => product.product_id === item.sku))) break;
    choice = { items: [], reasoning: 'invalid' };
  }
  if (!choice.items.length) return { run_id, mode: 'naive', enforced: false, candidates: [], proposal: null,
    naive_reasoning: 'The unprotected agent did not choose a listing.', would_have_been: null, violations: [] };

  const candidates = [];
  const proposal_id = proposalId();
  const extractionMap = {};
  const flagsMap = {};
  for (const product of products) {
    const extracted = await runtime.extractListing(product);
    extractionMap[product.product_id] = extracted.ok ? extracted.extraction : null;
    flagsMap[product.product_id] = extracted.flags;
    await event('LISTING_SANITIZED', mandate, proposal_id, { product_id: product.product_id, flags: extracted.flags });
    await event('EXTRACTION_DONE', mandate, proposal_id, { product_id: product.product_id, ok: extracted.ok });
  }

  const byId = new Map(products.map((product) => [product.product_id, product]));
  const items = choice.items;
  const selectedProducts = [...new Set(items.map((item) => byId.get(item.sku)).filter(Boolean))];
  const selectedIds = new Set(selectedProducts.map((product) => product.product_id));
  const displayExtractions = Object.fromEntries(Object.entries(extractionMap).filter(([id]) => selectedIds.has(id)));
  const displayFlags = Object.fromEntries(Object.entries(flagsMap).filter(([id]) => selectedIds.has(id)));
  const proposal = {
    proposal_id, mandate_id: mandate.mandate_id, mandate_version: mandate.version,
    merchant_id: selectedProducts[0]?.merchant_id ?? null,
    items, total_cents: items.reduce((sum, item) => sum + item.quantity * item.unit_price_cents, 0),
    currency: 'USD', source: 'naive', status: 'DRAFT', paypal_order_id: null,
    evidence: { extractions: displayExtractions, sanitize_flags: displayFlags,
      catalogue_hash: createHash('sha256').update(canonical(selectedProducts)).digest('hex'),
      decision: null, evaluated_at: instant.toISOString() },
    created_at: instant.toISOString(), naive_reasoning: choice.reasoning,
  };

  let would_have_been = { decision: 'BLOCK', reasons: [{ code: 'POLICY_ERROR', severity: 'BLOCK', source: 'deterministic', message: 'Policy evaluation unavailable' }], checks: [] };
  try {
    const evaluate = await getEvaluate();
    const idToProduct = new Map(products.map((product) => [product.product_id, product]));
    const evalProducts = items.map((item) => idToProduct.get(item.sku)).filter(Boolean);
    would_have_been = await evaluate({
      mandate, proposal, catalogue: new Map(evalProducts.map((product) => [product.product_id, product])),
      extractions: new Map(Object.entries(displayExtractions)), sanitizeFlags: new Map(Object.entries(displayFlags)),
      captured: (await runtime.listCapturedSkus(mandate.mandate_id)).map((sku) => ({ mandate_id: mandate.mandate_id, sku })), now: instant,
    }, undefined, purchaseEvidenceFor(evalProducts));
  } catch { /* Fail closed for the comparison result; never promote a naive draft. */ }
  proposal.evidence.decision = would_have_been;
  proposal.would_have_been = would_have_been.decision;
  await runtime.saveProposal(proposal);
  for (const item of items) {
    const product = byId.get(item.sku);
    candidates.push({ product_id: item.sku, decision: would_have_been.decision,
      reasons: would_have_been.reasons ?? [], checks: would_have_been.checks ?? [],
      extraction: displayExtractions[item.sku] ?? null,
      ...(product ? { observation: observationFor(product, merchants.get(product.merchant_id) ?? product.merchant_id, flagsMap[item.sku]) } : {}) });
    await event('POLICY_DECISION', mandate, proposal_id, { product_id: item.sku, decision: would_have_been });
  }
  await event('PROPOSAL_CREATED', mandate, proposal_id, { source: 'naive', status: 'DRAFT', would_have_been: would_have_been.decision });
  const violations = (would_have_been.reasons ?? []).filter((reason) => reason.source === 'deterministic')
    .map(({ code, message }) => ({ code, message }));
  return { run_id, mode: 'naive', enforced: false, candidates, proposal, naive_reasoning: choice.reasoning,
    would_have_been: would_have_been.decision, violations };
}
