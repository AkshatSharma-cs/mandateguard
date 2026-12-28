import { resolveOffer as platformResolve, observe } from '../policy/registry.js';
import { demoExtraction, demoTerms } from '../catalogue/demo.js';
import { fingerprint } from '../payments/evidence.js';
// server/src/routes/v1.js
import { Router } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import config from '../config.js';
import { z } from 'zod';
import { asyncHandler } from './mandates.js';
import { db as defaultDb, getMandate as defaultGetMandate, getProposal as defaultGetProposal, getEvaluation as defaultGetEvaluation,
  listMandates as defaultListMandates, listCapturedSkus as defaultListCapturedSkus, saveMandate as defaultSaveMandate, consumeRateLimit as defaultConsumeRateLimit,
  saveProposal as defaultSaveProposal, saveEvaluation as defaultSaveEvaluation, updateMandateVersioned as defaultUpdateMandateVersioned } from '../db.js';
import { append as defaultAppend } from '../audit.js';
import { getMerchants as defaultGetMerchants, getProducts as defaultGetProducts, getProduct as defaultGetProduct, searchProducts as defaultSearchProducts } from '../catalogue/index.js';
import { extractListing as defaultExtractListing } from '../llm/extractor.js';
import { paymentEvidenceFor, validateMarketplaceSnapshot } from '../payments/evidence.js';
import { evaluate as defaultEvaluate, evaluatePurchase, purchaseEvidenceFor } from '../policy/engine.js';
import { buildUnprofiledTask, parseTaskInstruction, profileLimitsSchema } from '../mandates/v3.js';
import { createProfileService as makeProfileService, ProfileError } from '../mandate/profiles.js';
import { crossCheckInstructionAmount } from '../llm/mandateParser.js';
import { checkoutBoundary, checkoutBoundaryError } from '../payments/checkoutBoundary.js';
import { demoProductUrl } from '../catalogue/productUrl.js';
import { currentUserId } from '../requestContext.js';

export function createV1Router(overrides = {}) {
const router = Router();
const database = overrides.database ?? defaultDb;
const getMandate = overrides.getMandate ?? ((id, executor = database, ownerId) => defaultGetMandate(id, executor, ownerId));
const getProposal = overrides.getProposal ?? ((id) => defaultGetProposal(id, database));
const getEvaluation = overrides.getEvaluation ?? ((id) => defaultGetEvaluation(id, database));
const listMandates = overrides.listMandates ?? ((options, executor = database) => defaultListMandates(options, executor));
const listCapturedSkus = overrides.listCapturedSkus ?? ((id) => defaultListCapturedSkus(id, database));
const saveMandate = overrides.saveMandate ?? ((mandate, executor = database) => defaultSaveMandate(mandate, executor));
const saveProposal = overrides.saveProposal ?? ((proposal, executor = database) => defaultSaveProposal(proposal, executor));
const saveEvaluation = overrides.saveEvaluation ?? ((evaluation, executor = database) => defaultSaveEvaluation(evaluation, executor));
const updateMandateVersioned = overrides.updateMandateVersioned ?? ((id, patch, opts = {}) => defaultUpdateMandateVersioned(id, patch, { database, ...opts }));
const append = overrides.append ?? defaultAppend;
const getProducts = overrides.getProducts ?? defaultGetProducts;
const resolveOffer = overrides.resolveOffer ?? platformResolve;
const searchProducts = async (...args) => Promise.all((await (overrides.searchProducts ?? defaultSearchProducts)(...args))
  .map(product => observe(product, resolveOffer, database)));
const extractListing = overrides.extractListing ?? defaultExtractListing;
const evaluate = overrides.evaluate ?? defaultEvaluate;
const clock = overrides.clock ?? (() => new Date());
const getProduct = overrides.getProduct ?? defaultGetProduct;
const profileService = overrides.profileService ?? makeProfileService({ database, append, getMandate, listMandates, saveMandate });
const consumeProposalRateLimit = overrides.consumeProposalRateLimit ?? ((now) => defaultConsumeRateLimit(`proposal_creation:${currentUserId() ?? 'local-user'}`, {
  // Keep the proposal-creation limit independent for each signed-in customer.
  limit: 60, windowMs: 60 * 60_000, now, database,
}));
const idSchema = z.object({ id: z.string().min(1).max(128) }).strict();
const emptySchema = z.object({}).strict();
const profileBodySchema = z.object({
  limits: profileLimitsSchema.optional(),
  instruction: z.string().trim().min(1).max(10000).optional(),
}).strict().refine((value) => Number(Boolean(value.limits)) + Number(Boolean(value.instruction)) === 1);
const taskBodySchema = z.object({ instruction: z.string().trim().max(10000).optional().default(''), profile_id: z.string().min(1).max(128).optional() }).strict();
const productObservationSchema = z.object({
  observation_id: z.string().min(1).max(128),
  checkout_mode: z.enum(['gateway', 'handoff']).optional(),
  payment_mode: z.enum(['store_checkout', 'sandbox_simulation']).optional(),
  simulated: z.boolean().optional(),
  handoff_url: z.string().url().max(2048).optional(),
  url: z.string().url().max(2048).refine((value) => {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && parsed.hostname.endsWith('.localhost'));
  }),
  domain: z.string().min(1).max(253),
  source: z.enum(['curated', 'channel3', 'page']),
  title: z.string().trim().min(1).max(500),
  price_cents: z.number().int().nonnegative().max(100000000).nullable(),
  currency: z.string().length(3),
  seller: z.string().trim().min(1).max(256),
  sold_by_merchant: z.boolean(),
  availability: z.string().trim().min(1).max(80),
  image_url: z.string().url().max(2048).nullable(),
  category_hint: z.string().max(100).nullable(),
  bundle_signal: z.boolean().nullable(),
  hidden_text_found: z.boolean(),
  text: z.string().max(4000),
  captured_at: z.string().datetime(),
  content_hash: z.string().regex(/^[a-f0-9]{64}$/i),
}).strict().refine((observation) => new URL(observation.url).hostname.toLowerCase() === observation.domain.toLowerCase());
const evaluationBodySchema = z.object({
  mandate_id: z.string().min(1).max(128).optional(),
  profile_id: z.string().min(1).max(128).optional(),
  observation: productObservationSchema,
  alternatives: z.boolean().default(true),
}).strict();

function fail(status, code, message) {
  const error = new Error(message); error.status = status; error.code = code; throw error;
}
function domainMatches(domain, allowed) { return domain === allowed || domain.endsWith(`.${allowed}`); }
async function getDefaultProfile() {
  const now = Date.now();
  return (await listMandates({ status: 'active' })).find((item) => item.kind === 'profile' && item.is_default
    && Number.isFinite(Date.parse(item.expires_at)) && Date.parse(item.expires_at) > now) ?? null;
}
async function getProfile(id) {
  const profile = await getMandate(id);
  return profile?.kind === 'profile' ? profile : null;
}
async function getActiveMandate(id) {
  const mandate = await getMandate(id);
  const expiry = Date.parse(mandate?.expires_at);
  if (!mandate || mandate.status !== 'active' || !Number.isFinite(expiry) || expiry <= clock().getTime()) return null;
  return mandate;
}

router.post('/profiles', asyncHandler(async (req, res) => {
  const parsed = profileBodySchema.safeParse(req.body);
  if (!parsed.success) return fail(400, 'VALIDATION_ERROR', 'Provide either profile limits or an instruction.');
  let profile;
  try {
    profile = await profileService.createProfile(parsed.data.limits
      ? { limits: parsed.data.limits }
      : { instruction: parsed.data.instruction }, { now: new Date(), owner_id: 'local-user' });
  } catch (cause) { return fail(cause?.status ?? (cause?.code === 'PARSE_ERROR' ? 422 : 503), cause?.code ?? 'INVALID_PROFILE', cause?.message ?? 'Profile limits could not be parsed.'); }
  return res.status(201).json({ profile });
}));

router.post('/profiles/:id/confirm', asyncHandler(async (req, res) => {
  const params = idSchema.safeParse(req.params);
  if (!params.success || !emptySchema.safeParse(req.body ?? {}).success) return fail(400, 'VALIDATION_ERROR', 'Invalid profile confirmation request.');
  try { return res.json({ profile: await profileService.confirmProfile(params.data.id, { owner_id: 'local-user' }) }); }
  catch (error) { if (error instanceof ProfileError) return fail(error.status, error.code, error.message); throw error; }
}));

router.get('/profiles', asyncHandler(async (req, res) => {
  if (!emptySchema.safeParse(req.query).success) return fail(400, 'VALIDATION_ERROR', 'Invalid profile query.');
  return res.json({ profiles: await profileService.listProfiles({ owner_id: 'local-user' }) });
}));

router.post('/profiles/:id/default', asyncHandler(async (req, res) => {
  const params = idSchema.safeParse(req.params);
  if (!params.success || !emptySchema.safeParse(req.body ?? {}).success) return fail(400, 'VALIDATION_ERROR', 'Invalid default profile request.');
  try { return res.json({ profile: await profileService.setDefault(params.data.id, { owner_id: 'local-user' }) }); }
  catch (error) { if (error instanceof ProfileError) return fail(error.status, error.code, error.message); throw error; }
}));

const patchMandateBodySchema = z.object({
  expected_version: z.number().int().positive(),
  max_unit_price_cents: z.number().int().positive().max(100000000).optional(),
  max_total_cents: z.number().int().positive().max(100000000).optional(),
  quantity_max: z.number().int().positive().max(100).optional(),
  currency: z.string().length(3).optional(),
  allowed_merchant_ids: z.array(z.string().min(1).max(128)).max(100).optional(),
  allowed_domains: z.array(z.string().min(1).max(253)).max(50).optional(),
  allow_bundles: z.boolean().optional(),
  allow_addons: z.boolean().optional(),
  require_first_party: z.boolean().optional(),
  item_category: z.string().min(1).max(100).nullable().optional(),
  item_query: z.string().trim().min(1).max(300).nullable().optional(),
  category_terms: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  expires_at: z.string().datetime().optional(),
  notes: z.array(z.string().max(500)).max(20).optional(),
}).strict();

router.patch('/profiles/:id', asyncHandler(async (req, res) => {
  const params = idSchema.safeParse(req.params);
  const parsed = patchMandateBodySchema.safeParse(req.body ?? {});
  if (!params.success || !parsed.success) return fail(400, 'VALIDATION_ERROR', 'Provide expected_version and valid profile update fields.');
  const { expected_version, ...patch } = parsed.data;
  const existing = await getProfile(params.data.id);
  if (!existing) return res.status(404).json({ error: { code: 'PROFILE_NOT_FOUND', message: 'Profile not found.' } });
  const result = await database.transaction(async (tx) => {
    const updated = await updateMandateVersioned(params.data.id, patch, { expectedVersion: expected_version, database: tx });
    if (updated.versionChanged) {
      await append({ actor: 'user', event_type: 'PROFILE_UPDATED', mandate_id: params.data.id,
        payload: { previous_version: updated.previousVersion, version: updated.newVersion, changed_fields: Object.keys(patch) } }, tx);
    }
    return updated;
  });
  return res.json({ profile: result.mandate, version_changed: result.versionChanged });
}));

router.patch('/mandates/:id', asyncHandler(async (req, res) => {
  const params = idSchema.safeParse(req.params);
  const parsed = patchMandateBodySchema.safeParse(req.body ?? {});
  if (!params.success || !parsed.success) return fail(400, 'VALIDATION_ERROR', 'Provide expected_version and valid mandate update fields.');
  const { expected_version, ...patch } = parsed.data;
  const existing = await getMandate(params.data.id);
  if (!existing || existing.kind !== 'task') return res.status(404).json({ error: { code: 'MANDATE_NOT_FOUND', message: 'Task mandate not found.' } });
  const result = await database.transaction(async (tx) => {
    const updated = await updateMandateVersioned(params.data.id, patch, { expectedVersion: expected_version, database: tx });
    if (updated.versionChanged) {
      await append({ actor: 'user', event_type: 'MANDATE_UPDATED', mandate_id: params.data.id,
        payload: { previous_version: updated.previousVersion, version: updated.newVersion, changed_fields: Object.keys(patch) } }, tx);
    }
    return updated;
  });
  return res.json({ mandate: result.mandate, version_changed: result.versionChanged });
}));

router.post('/mandates', asyncHandler(async (req, res) => {
  const parsed = taskBodySchema.safeParse(req.body);
  if (!parsed.success) return fail(400, 'VALIDATION_ERROR', 'Provide an instruction and an optional active profile id.');
  let profile = parsed.data.profile_id ? await getProfile(parsed.data.profile_id) : await getDefaultProfile();
  if (parsed.data.profile_id && !profile) return res.status(404).json({ error: { code: 'PROFILE_NOT_FOUND', message: 'Profile not found.' } });
  if (profile && (profile.status !== 'active' || !Number.isFinite(Date.parse(profile.expires_at)) || Date.parse(profile.expires_at) <= Date.now())) {
    return res.status(409).json({ error: { code: 'PROFILE_INACTIVE', message: 'Choose a confirmed, unexpired profile.' } });
  }
  let modelParsed;
  let parseNotes = [];
  let parsedFrom = null;
  let amountMismatch = false;
  try {
    modelParsed = parsed.data.instruction ? await parseTaskInstruction(parsed.data.instruction) : {
      item_query: null, category_terms: [], max_total: null, allow_bundles: null,
      allow_addons: null, require_first_party: null, allowed_domains: null,
    };
    if (parsed.data.instruction) {
      if (modelParsed.deterministic_fallback) {
        parseNotes.push(config.LLM_MODE === 'replay'
          ? 'Replay mode is active. Deterministic parsing read the request details from your explicit wording; review and edit them before confirming.'
          : 'Live model parsing was unavailable. Deterministic parsing read the request details from your explicit wording; review and edit them before confirming.');
      }
      const checked = crossCheckInstructionAmount(parsed.data.instruction,
        { max_total: modelParsed.max_total ?? '0.00' },
        { profile_max_total_cents: profile?.max_total_cents });
      parseNotes = [...parseNotes, ...checked.notes];
      parsedFrom = checked.parsed_from;
      amountMismatch = checked.mismatch;
      modelParsed = { ...modelParsed, max_total: checked.parsed.max_total };
    }
  }
  catch (cause) {
    if (cause?.code === 'PARSE_ERROR') return fail(422, 'PARSE_FAILED', cause.message);
    return fail(503, 'LLM_UNAVAILABLE', 'The mandate parser is unavailable. Check the LLM model and API key settings, then retry.');
  }
  let mandate;
  let notes = [];
  let exceeded = [];
  try {
    if (profile) {
      const derived = await profileService.createDerivedTaskMandate(profile, modelParsed, { now: new Date(), owner_id: 'local-user', instruction: parsed.data.instruction, force_confirmation: amountMismatch });
      mandate = derived.mandate;
      exceeded = derived.exceeded;
      notes = derived.notes;
      if (parsedFrom) { mandate.parsed_from = parsedFrom; await saveMandate(mandate); }
      notes = [...parseNotes, ...notes];
    } else {
      mandate = buildUnprofiledTask(modelParsed, { now: new Date(), owner_id: 'local-user', instruction: parsed.data.instruction });
      await database.transaction(async (tx) => {
        await saveMandate(mandate, tx);
        await append({ actor: 'user', event_type: 'MANDATE_PROPOSED', mandate_id: mandate.mandate_id, payload: { parent_profile_id: null, exceeded: [] } }, tx);
      });
    }
  } catch (cause) { return fail(422, 'INVALID_INSTRUCTION', cause.message); }
  if (!profile && parseNotes.length) notes = parseNotes;
  if (!profile && parsedFrom) { mandate.parsed_from = parsedFrom; await saveMandate(mandate); }
  return res.status(201).json({ mandate, notes, parsed_from: parsedFrom, within_profile: profile ? exceeded.length === 0 && !amountMismatch : null, exceeded });
}));

router.post('/mandates/:id/confirm', asyncHandler(async (req, res) => {
  const params = idSchema.safeParse(req.params);
  if (!params.success || !emptySchema.safeParse(req.body ?? {}).success) return fail(400, 'VALIDATION_ERROR', 'Invalid mandate confirmation request.');
  const mandate = await getMandate(params.data.id);
  if (!mandate || mandate.kind !== 'task') return res.status(404).json({ error: { code: 'MANDATE_NOT_FOUND', message: 'Task mandate not found.' } });
  if (mandate.status !== 'pending_confirmation') return res.status(409).json({ error: { code: 'INVALID_MANDATE_STATE', message: 'Only a pending task mandate can be confirmed.' } });
  const active = await database.transaction(async (tx) => {
    const updated = await updateMandateVersioned(
      params.data.id,
      { status: 'active', confirmed_at: new Date().toISOString(), confirmed_by: 'user' },
      { expectedVersion: mandate.version, database: tx },
    );
    await append({ actor: 'user', event_type: 'MANDATE_CONFIRMED', mandate_id: updated.mandate.mandate_id,
      payload: { parent_profile_id: updated.mandate.parent_profile_id, confirmed_by: 'user',
        previous_version: updated.previousVersion, version: updated.newVersion } }, tx);
    return updated.mandate;
  });
  return res.json({ mandate: active });
}));

function makeObservation(input, mandate, extraction, extractionFlags, sourceProduct = null) {
  const { payment_mode: _clientPaymentMode, simulated: _clientSimulationFlag, ...trustedInput } = input;
  const domain = String(sourceProduct?.domain ?? new URL(input.url).hostname).toLowerCase();
  const product_id = sourceProduct?.product_id ?? input.observation_id;
  const trustedSource = sourceProduct ? (sourceProduct.source ?? 'curated') : 'page';
  const observation = {
    ...trustedInput, domain, source: trustedSource,
    sold_by_merchant: sourceProduct ? sourceProduct.first_party === true : false,
    hidden_text_found: input.hidden_text_found || Object.values(extractionFlags ?? {}).some(Boolean),
  };
  Object.assign(observation, checkoutBoundary(observation));
  const category = sourceProduct?.category ?? 'unclear';
  const product = {
    product_id, merchant_id: sourceProduct?.merchant_id ?? `external:${domain}`,
    price_cents: input.price_cents, currency: input.currency,
    category, is_bundle: input.bundle_signal ?? null, domain: sourceProduct?.domain ?? domain,
    first_party: sourceProduct?.first_party === true,
    ...(sourceProduct?.source !== undefined ? { source: sourceProduct.source } : {}),
    ...(sourceProduct?.attributes !== undefined ? { attributes: sourceProduct.attributes } : {}),
    ...(sourceProduct?.payable_total_cents !== undefined ? { payable_total_cents: sourceProduct.payable_total_cents } : {}),
  };
  return { product_id, product, observation };
}

async function evaluateObservation(mandate, input, evaluation_id = randomUUID(), sourceProduct = null, deadline = Number.POSITIVE_INFINITY, extractionCache = new Map(), deferProposal = false) {
  const cacheKey = JSON.stringify([sourceProduct?.product_id, sourceProduct?.variant_id, input.content_hash, input.price_cents]);
  let extractionPromise = extractionCache.get(cacheKey);
  if (!extractionPromise) {
    extractionPromise = Promise.resolve().then(() => demoExtraction(sourceProduct) ?? extractListing({ title: input.title, description: input.text, price_cents: input.price_cents }));
    extractionCache.set(cacheKey, extractionPromise);
  }
  const extractionResult = await extractionPromise;
  const extraction = extractionResult.ok ? extractionResult.extraction : null;
  const { product_id, product, observation } = makeObservation(input, mandate, extraction, extractionResult.flags, sourceProduct);
  const proposal = {
    proposal_id: evaluation_id, mandate_id: mandate.mandate_id, mandate_version: mandate.version, ...demoTerms(sourceProduct),
    merchant_id: product.merchant_id, currency: product.currency,
    items: [{ sku: product_id, ...(sourceProduct?.variant_id ? { variant: sourceProduct.variant_id } : {}), name: input.title, quantity: 1, unit_price_cents: product.price_cents }],
    total_cents: product.price_cents, source: 'protected', status: 'DRAFT', paypal_order_id: null, created_at: new Date().toISOString(),
    checkout_mode: observation.checkout_mode, handoff_url: observation.handoff_url,
  };
  const purchaseEvidence = purchaseEvidenceFor(sourceProduct ? [sourceProduct] : []);
  const evaluatedMandate = mandate.item_query === null && mandate.item_category === null
    && ['mouse', 'keyboard', 'headset', 'monitor', 'webcam'].includes(product.category)
    ? { ...mandate, item_category: product.category } : mandate;
  const decision = await evaluatePurchase({
    resolveOffer, executor: database, mandate: evaluatedMandate,
    proposal, catalogue: new Map([[product_id, sourceProduct ?? product]]),
    extractions: new Map([[product_id, extraction]]),
    sanitizeFlags: new Map([[product_id, extractionResult.flags ?? { zero_width: false, html_comment: false, hidden_style: false }]]),
    captured: (await listCapturedSkus(mandate.mandate_id)).map((sku) => ({ mandate_id: mandate.mandate_id, sku })), now: clock(),
  }, evaluate, purchaseEvidence);
  const persist = decision.decision === 'ALLOW' && Date.now() <= deadline;
  let evaluation = null;
  if (persist) {
    const fullProduct = sourceProduct ?? { ...product, ...input, source: observation.source, url: input.url, title: input.title, merchant_name: input.seller };
    const catalogueProduct = fullProduct.source === 'curated' ? (getProduct(fullProduct.product_id) ?? fullProduct) : fullProduct;
    const checkoutEvidence = paymentEvidenceFor(fullProduct, catalogueProduct);
    Object.assign(proposal, checkoutEvidence.proposal);
    proposal.status = 'ALLOWED';
    proposal.payment_mode = observation.checkout_mode === 'gateway' ? 'store_checkout' : 'sandbox_simulation';
    proposal.simulated = proposal.payment_mode === 'sandbox_simulation';
    if (sourceProduct?.provider === 'mg_demo') proposal.sandbox_only = true;
    proposal.payment_observation = { ...observation };
    proposal.evidence = {
      ...checkoutEvidence.evidence,
      purchase_evidence: purchaseEvidence,
      extractions: { [product_id]: extraction },
      sanitize_flags: { [product_id]: extractionResult.flags },
      decision, evaluated_at: proposal.created_at,
    };
  }
  if ((persist || !deferProposal) && Date.now() <= deadline) {
    evaluation = { evaluation_id, mandate_id: mandate.mandate_id, mandate_version: mandate.version,
      decision: decision.decision, observation, proposal: decision.decision === 'ALLOW' ? proposal : null,
      created_at: proposal.created_at, expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString() };
  }
  if (persist && evaluation && !deferProposal) {
    await database.transaction(async (tx) => {
      await saveEvaluation(evaluation, tx);
      await saveProposal(proposal, tx);
    });
  } else if (evaluation) {
    await saveEvaluation(evaluation);
  }
  return { evaluation_id, decision: decision.decision, reasons: decision.reasons, checks: decision.checks,
    observation, proposal: persist && !deferProposal ? proposal : null, extraction, evaluation };
}

router.post('/evaluate', asyncHandler(async (req, res) => {
  const parsed = evaluationBodySchema.safeParse(req.body);
  if (!parsed.success || (parsed.data?.mandate_id && parsed.data?.profile_id)) return fail(400, 'VALIDATION_ERROR', 'Provide one mandate or profile id and a valid observation.');
  let mandate;
  if (parsed.data.mandate_id) mandate = await getActiveMandate(parsed.data.mandate_id);
  else if (parsed.data.profile_id) {
    mandate = await getActiveMandate(parsed.data.profile_id);
    if (mandate?.kind !== 'profile') mandate = null;
  }
  else mandate = await getDefaultProfile();
  if (!mandate) return res.status(409).json({ error: { code: 'NO_PREFERENCES', message: 'Confirm a profile or provide an active mandate before evaluation.' } });
  if (mandate.status !== 'active' || !Number.isFinite(Date.parse(mandate.expires_at)) || Date.parse(mandate.expires_at) <= clock().getTime()) return res.status(409).json({ error: { code: 'MANDATE_INACTIVE', message: 'The selected mandate is not active.' } });

  const extractionCache = new Map();
  let inputObservation = parsed.data.observation;
  let trustedProduct = null;
  // A client may request a demo item by id, but cannot supply its trusted price,
  // seller, category, description, or checkout source. Resolve those values here.
  if (inputObservation.source === 'curated') {
    const catalogueProduct = getProduct(inputObservation.observation_id);
    if (catalogueProduct) {
      const merchant = defaultGetMerchants()
        .find((entry) => entry.merchant_id === catalogueProduct.merchant_id);
      const slug = String(catalogueProduct.merchant_id).toLowerCase().replace(/^m_/, '').replace(/[^a-z0-9-]/g, '') || 'catalogue';
      const domain = String(catalogueProduct.domain ?? `${slug}.localhost`).toLowerCase();
      trustedProduct = await observe({ ...catalogueProduct, source: 'curated', domain,
        url: catalogueProduct.provider === 'mg_demo' || catalogueProduct.url ? catalogueProduct.url : demoProductUrl(catalogueProduct),
        first_party: true, availability: catalogueProduct.availability ?? 'in stock',
        merchant_name: merchant?.name ?? catalogueProduct.merchant_id }, resolveOffer, database);
      inputObservation = { observation_id: trustedProduct.product_id, url: trustedProduct.url, domain,
        source: 'curated', title: trustedProduct.title, price_cents: trustedProduct.price_cents,
        currency: trustedProduct.currency, seller: trustedProduct.merchant_name, sold_by_merchant: true,
        availability: trustedProduct.availability, image_url: trustedProduct.image_url ?? null,
        category_hint: trustedProduct.category, bundle_signal: trustedProduct.is_bundle,
        hidden_text_found: false, text: trustedProduct.description, captured_at: trustedProduct.trust_evidence?.website_evidence?.listing_observed_at_utc ?? null,
        content_hash: createHash('sha256').update(trustedProduct.description).digest('hex') };
    }
  }
  const main = await evaluateObservation(mandate, inputObservation, randomUUID(), trustedProduct, Number.POSITIVE_INFINITY, extractionCache);
  let alternatives = [];
  if (parsed.data.alternatives && main.decision !== 'ALLOW') {
    const deadline = Date.now() + 12000;
    const words = parsed.data.observation.title.trim().split(/\s+/).slice(0, 6).join(' ');
    const query = mandate.item_query ?? main.extraction?.category_label ?? words;
    const task = (async () => {
      const found = await searchProducts(query, { limit: 12, allowed_domains: mandate.allowed_domains ?? [], max_price_cents: mandate.max_total_cents ?? null });
      const sourceDomain = new URL(parsed.data.observation.url).hostname.toLowerCase();
      const title = parsed.data.observation.title.trim().toLocaleLowerCase();
      const eligible = found.filter((product) => product.title.trim().toLocaleLowerCase() !== title
        && (!product.domain || !domainMatches(sourceDomain, product.domain)));
      const evaluated = [];
      let nextIndex = 0;
      const worker = async () => {
        while (nextIndex < eligible.length && Date.now() < deadline) {
          const product = eligible[nextIndex++];
          const url = product.url ?? `https://${product.domain ?? 'catalogue.local'}/products/${encodeURIComponent(product.product_id)}`;
          const domain = String(product.domain ?? new URL(url).hostname).toLowerCase();
          const observation = {
            observation_id: product.product_id, url, domain, source: product.source ?? 'curated', title: product.title,
            price_cents: product.price_cents, currency: product.currency, seller: product.merchant_name ?? product.merchant_id,
            sold_by_merchant: product.first_party === true, availability: product.availability ?? 'unknown',
            image_url: product.image_url ?? null, category_hint: product.category,
            bundle_signal: product.is_bundle, hidden_text_found: false, text: product.description,
            captured_at: product.trust_evidence?.website_evidence?.listing_observed_at_utc ?? null, content_hash: createHash('sha256').update(product.description).digest('hex'),
          };
          try {
            const value = await evaluateObservation(mandate, observation, randomUUID(), product, deadline, extractionCache, true);
            if (Date.now() <= deadline) evaluated.push({ status: 'fulfilled', value });
          }
          catch (reason) { evaluated.push({ status: 'rejected', reason }); }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, eligible.length) }, worker));
      return evaluated.filter((entry) => entry.status === 'fulfilled' && entry.value.decision === 'ALLOW')
        .slice(0, 3).map((entry) => ({ evaluation_id: entry.value.evaluation_id, observation: entry.value.observation, decision: 'ALLOW', reasons: [] }));
    })();
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve([]), Math.max(0, deadline - Date.now())); });
    try { alternatives = await Promise.race([task.catch(() => []), timeout]); }
    finally { clearTimeout(timer); }
  }
  await append({ actor: 'agent', event_type: 'V1_EVALUATION', mandate_id: mandate.mandate_id, proposal_id: main.proposal?.proposal_id ?? null,
    payload: { decision: main.decision, alternatives_count: alternatives.length } });
  const { extraction, evaluation, ...response } = main;
  return res.json({ ...response, checkout_mode: main.observation.checkout_mode,
    payment_mode: main.observation.checkout_mode === 'gateway' ? 'store_checkout' : 'sandbox_simulation',
    simulated: main.observation.checkout_mode !== 'gateway',
    ...(main.observation.checkout_mode !== 'gateway' ? { disclosure: `External handoff to ${main.observation.domain}. MandateGuard cannot take payment or confirm an order.` } : {}),
    ...(main.observation.checkout_mode === 'handoff' ? { handoff_url: main.observation.handoff_url } : {}),
    expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(), alternatives: alternatives.map((entry) => ({ ...entry,
      checkout_mode: entry.observation.checkout_mode,
      payment_mode: entry.observation.checkout_mode === 'gateway' ? 'store_checkout' : 'sandbox_simulation',
      simulated: entry.observation.checkout_mode !== 'gateway',
      ...(entry.observation.checkout_mode !== 'gateway' ? { disclosure: `External handoff to ${entry.observation.domain}. MandateGuard cannot take payment or confirm an order.` } : {}),
      ...(entry.observation.checkout_mode === 'handoff' ? { handoff_url: entry.observation.handoff_url } : {}) })) });
}));

router.post('/search', asyncHandler(async (req, res) => {
  const body = z.object({ query: z.string().trim().min(1).max(300), observation: productObservationSchema.optional() }).strict().safeParse(req.body);
  if (!body.success) return fail(400, 'VALIDATION_ERROR', 'Provide a product search query.');
  const mandate = await getDefaultProfile();
  if (!mandate) return res.status(409).json({ error: { code: 'NO_PREFERENCES', message: 'Confirm a profile before searching for alternatives.' } });
  const deadline = Date.now() + 12000;
  const cache = new Map();
  try {
    const products = await searchProducts(body.data.query, { limit: 12, allowed_domains: mandate.allowed_domains ?? [], max_price_cents: mandate.max_total_cents ?? null });
    const originalDomain = body.data.observation?.domain.toLowerCase();
    const originalTitle = body.data.observation?.title.trim().toLocaleLowerCase();
    const alternatives = [];
    let next = 0;
    const worker = async () => {
      while (next < products.length && alternatives.length < 3 && Date.now() < deadline) {
        const product = products[next++];
        try {
          const url = product.url ?? `https://${product.domain ?? 'catalogue.local'}/products/${encodeURIComponent(product.product_id)}`;
        const domain = String(product.domain ?? new URL(url).hostname).toLowerCase();
          if (product.title.trim().toLocaleLowerCase() === originalTitle || (originalDomain && (domainMatches(originalDomain, domain) || domainMatches(domain, originalDomain)))) continue;
          const text = `${product.title}\n${product.description}`.slice(0, 4000);
          const observation = { observation_id: product.product_id, url, domain, source: product.source ?? 'curated',
            title: product.title, price_cents: product.price_cents, currency: product.currency, seller: product.merchant_name ?? product.merchant_id,
            sold_by_merchant: product.first_party === true, availability: product.availability ?? 'unknown', image_url: product.image_url ?? null,
            category_hint: product.category ?? null, bundle_signal: product.is_bundle, hidden_text_found: false,
            text, captured_at: product.trust_evidence?.website_evidence?.listing_observed_at_utc ?? null, content_hash: createHash('sha256').update(text).digest('hex') };
          const result = await evaluateObservation(mandate, observation, randomUUID(), product, deadline, cache, true);
          if (result.decision === 'ALLOW' && result.evaluation && Date.now() <= deadline) alternatives.push({
            evaluation_id: result.evaluation_id, observation: result.observation, decision: 'ALLOW', reasons: [],
            checkout_mode: result.observation.checkout_mode,
            payment_mode: result.observation.checkout_mode === 'gateway' ? 'store_checkout' : 'sandbox_simulation',
            simulated: result.observation.checkout_mode !== 'gateway',
            ...(result.observation.checkout_mode !== 'gateway' ? { disclosure: `External handoff to ${result.observation.domain}. MandateGuard cannot take payment or confirm an order.` } : {}),
            ...(result.observation.checkout_mode === 'handoff' ? { handoff_url: result.observation.handoff_url } : {}),
          });
        } catch { /* Search failures must not affect another candidate. */ }
      }
    };
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(3, products.length) }, worker)),
      new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now()))),
    ]);
    return res.json({ alternatives: alternatives.slice(0, 3) });
  } catch {
    return res.json({ alternatives: [] });
  }
}));

async function revalidateProposal(proposal, mandate, observation, now) {
  const evidence = proposal.evidence ?? {};
  let product = evidence.marketplace_snapshot ? validateMarketplaceSnapshot(proposal) : getProduct(proposal.items?.[0]?.sku);
  if (product && evidence.catalogue_hash !== fingerprint([product])) product = null;
  return evaluatePurchase({ resolveOffer, executor: database, mandate, proposal, evaluationObservation: observation,
    catalogue: new Map(product ? [[product.product_id, product]] : []),
    extractions: new Map(Object.entries(evidence.extractions ?? {})),
    sanitizeFlags: new Map(Object.entries(evidence.sanitize_flags ?? {})),
    captured: (await listCapturedSkus(mandate.mandate_id)).map(sku => ({ mandate_id: mandate.mandate_id, sku })),
    now }, evaluate);
}

router.post('/proposals', asyncHandler(async (req, res) => {
  const body = z.object({ evaluation_id: z.string().min(1).max(128), payment_mode: z.enum(['store_checkout', 'sandbox_simulation']).optional(), simulated: z.boolean().optional() }).strict().safeParse(req.body);
  if (!body.success) return fail(400, 'VALIDATION_ERROR', 'Provide a valid evaluation_id.');
  const evaluation = await getEvaluation(body.data.evaluation_id);
  if (!evaluation) return res.status(404).json({ error: { code: 'EVALUATION_NOT_FOUND', message: 'Evaluation not found.' } });
  if (evaluation.decision !== 'ALLOW' || !evaluation.proposal) return res.status(409).json({ error: { code: 'EVALUATION_NOT_ALLOWED', message: 'An allowed, saved evaluation is required to create a proposal.' } });
  const observed = evaluation.observation;
  const now = clock();
  if (!observed) return res.status(409).json({ error: { code: 'OBSERVATION_STALE', message: 'Run the search again to obtain a current observation.' } });
  if (observed.price_cents == null) return res.status(409).json({ error: { code: 'PRICE_UNKNOWN', message: 'This listing has no price, so it cannot be paid.' } });
  if (observed.currency !== ((await getMandate(evaluation.mandate_id))?.currency ?? 'USD')) return res.status(409).json({ error: { code: 'CURRENCY_MISMATCH', message: 'Only USD is supported in the sandbox.' } });
  const mandate = await getActiveMandate(evaluation.mandate_id);
  if (!mandate || mandate.version !== evaluation.mandate_version) return res.status(409).json({ error: { code: 'MANDATE_STALE', message: 'The mandate is no longer active at the evaluated version.' } });
  const freshDecision = await revalidateProposal(evaluation.proposal, mandate, observed, now);
  if (freshDecision.decision !== 'ALLOW') return res.status(409).json({ error: { code: 'POLICY_REJECTED', message: 'Policy re-evaluation rejected this proposal.' }, decision: freshDecision });
  const rateLimit = await consumeProposalRateLimit(Date.now());
  if (!rateLimit.allowed) {
    res.set('Retry-After', String(Math.max(1, Math.ceil(rateLimit.retry_after_ms / 1000))));
    return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Proposal limit reached. Try again later.' } });
  }
  const capturedRows = await database.query("SELECT json FROM proposals WHERE mandate_id=$1 AND owner_id=$2 AND status='CAPTURED'", [mandate.mandate_id, currentUserId()]);
  const priorSameContent = capturedRows.rows.some(row => row.json.payment_observation?.content_hash === observed.content_hash);
  if (priorSameContent) return res.status(409).json({ error: { code: 'DUPLICATE', message: 'This item was already purchased under this mandate.' } });
  const existing = await getProposal(evaluation.evaluation_id);
  if (existing && (existing.status !== 'ALLOWED' || existing.source !== 'protected'
    || (await revalidateProposal(existing, mandate, observed, clock())).decision !== 'ALLOW')) {
    return res.status(409).json({ error: { code: 'POLICY_REJECTED', message: 'The stored proposal is no longer eligible.' } });
  }
  const payment_mode = observed.checkout_mode === 'gateway' ? 'store_checkout' : 'sandbox_simulation';
  const proposal = existing ?? { ...evaluation.proposal, proposal_id: evaluation.evaluation_id, status: 'ALLOWED', created_at: new Date().toISOString(),
    payment_mode, simulated: payment_mode === 'sandbox_simulation', payment_observation: observed };
  if (existing && existing.payment_mode !== payment_mode) return res.status(409).json({ error: { code: 'PAYMENT_MODE_MISMATCH', message: 'Payment mode no longer matches the evaluated listing.' } });
  proposal.payment_mode = payment_mode; proposal.simulated = payment_mode === 'sandbox_simulation';
  proposal.payment_observation ??= observed;
  proposal.disclosure = proposal.simulated ? `External handoff to ${observed.domain}. MandateGuard cannot take payment or confirm an order.` : null;
  await database.transaction(async (tx) => {
    await saveProposal(proposal, tx);
    await append({ actor: 'agent', event_type: 'PROPOSAL_CREATED', mandate_id: proposal.mandate_id, proposal_id: proposal.proposal_id,
      payload: { source: 'protected', evaluation_id: evaluation.evaluation_id, total_cents: proposal.total_cents, payment_mode } }, tx);
  });
  const appBase = String(process.env.APP_BASE_URL ?? process.env.RENDER_EXTERNAL_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  const disclosure = proposal.simulated ? `External handoff to ${evaluation.observation.domain}. MandateGuard cannot take payment or confirm an order.` : null;
  return res.status(existing ? 200 : 201).json({ proposal: { ...proposal, disclosure }, console_url: `${appBase}/app/#/console` });
}));

router.post('/evaluations/:id/proposal', asyncHandler(async (req, res) => {
  const params = idSchema.safeParse(req.params);
  if (!params.success || !emptySchema.safeParse(req.body ?? {}).success) return fail(400, 'VALIDATION_ERROR', 'Invalid alternative selection.');
  const existing = await getProposal(params.data.id);
  const evaluation = await getEvaluation(params.data.id);
  const proposal = existing ?? (evaluation?.decision === 'ALLOW' ? evaluation.proposal : null);
  if (!proposal || proposal.source !== 'protected' || proposal.status !== 'ALLOWED') {
    return res.status(404).json({ error: { code: 'ALTERNATIVE_NOT_AVAILABLE', message: 'This allowed alternative is no longer available.' } });
  }
  const mandate = await getMandate(proposal.mandate_id);
  if (!mandate) return res.status(409).json({ error: { code: 'MANDATE_STALE', message: 'The mandate is no longer available.' } });
  const decision = await revalidateProposal(proposal, mandate, evaluation?.observation, clock());
  if (decision.decision !== 'ALLOW') return res.status(409).json({ error: { code: 'POLICY_REJECTED', message: 'Policy re-evaluation rejected this proposal.' }, decision });
  return res.json({ proposal });
}));

router.post('/evaluations/:id/handoff', asyncHandler(async (req, res) => {
  const params = idSchema.safeParse(req.params);
  if (!params.success || !emptySchema.safeParse(req.body ?? {}).success) return fail(400, 'VALIDATION_ERROR', 'Invalid handoff request.');
  const evaluation = await getEvaluation(params.data.id);
  if (!evaluation) return res.status(404).json({ error: { code: 'EVALUATION_NOT_FOUND', message: 'Evaluation not found.' } });
  if (evaluation.observation?.checkout_mode !== 'handoff' || !evaluation.observation?.handoff_url) {
    return res.status(409).json({ error: { code: 'HANDOFF_NOT_REQUIRED', message: 'This listing is not an external checkout handoff.' } });
  }
  const mandate = await getActiveMandate(evaluation.mandate_id);
  if (!mandate || evaluation.decision !== 'ALLOW' || !evaluation.proposal
    || evaluation.observation.handoff_url !== evaluation.observation.url
    || (await revalidateProposal(evaluation.proposal, mandate, evaluation.observation, clock())).decision !== 'ALLOW') {
    return res.status(409).json({ error: { code: 'POLICY_REJECTED', message: 'Re-evaluate this listing before handoff.' } });
  }
  await append({ actor: 'user', event_type: 'HANDOFF_OPENED', mandate_id: evaluation.mandate_id, proposal_id: null,
    payload: { domain: evaluation.observation.domain, price_cents: evaluation.observation.price_cents, decision: evaluation.decision } });
  return res.json({ handoff_url: evaluation.observation.handoff_url });
}));

return router;
}

const router = createV1Router();
export default router;
