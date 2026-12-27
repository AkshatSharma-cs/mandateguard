import { resolveOffer as platformResolve, handoffOnly } from '../policy/registry.js';
// server/src/routes/payments.js
import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from './mandates.js';
import { enrolled } from '../catalogue/demo.js';
import { ready, buyerLink } from '../paypal/sandbox.js';
import { webhook } from '../paypal/webhook.js';
import { reconcile } from '../payments/reconcile.js';
import * as defaultPaypal from '../paypal/client.js';
import * as defaultStorage from '../db.js';
import { append as appendAudit, list as listAudit, verifyChain } from '../audit.js';
import { config } from '../config.js';
import { buildCatalogueMap, getMerchants } from '../catalogue/index.js';
import { evaluate, evaluatePurchase } from '../policy/engine.js';
import { verifyBeforeCapture } from '../capture/verify.js';
import { fromCents, toCents } from '../money.js';
import { fingerprint } from '../payments/evidence.js';
import { createApprovalService, ApprovalError } from '../approvals/service.js';
import { fingerprintCheckoutRequest, purchaseTerms } from '../approvals/snapshot.js';
import { matchesOrder, paymentAttempts, withPaymentDeadline, authorizationDeadline, dispatchGuard, PaymentAuthorizationExpired } from '../payments/attempts.js';
import { currentUserId } from '../requestContext.js';

const paramSchema = z.object({ id: z.string().min(1).max(128) }).strict();
const approvalParamSchema = z.object({ approvalId: z.string().uuid() }).strict();
const createApprovalBodySchema = z.object({
  ttl_seconds: z.number().int().min(30).max(86400).optional(),
}).strict();
const checkoutBodySchema = z.object({
  approval_id: z.string().uuid().optional(),
  idempotency_key: z.string().trim().min(1).max(128).optional(),
}).strict();
const captureBodySchema = z.object({ order_id: z.string().min(1).max(128) }).strict();

const failValidation = (message = 'Invalid request input') => {
  const error = new Error(message); error.status = 400; error.code = 'VALIDATION_ERROR'; throw error;
};

export function createPaymentsRouter({
  paypal = defaultPaypal,
  storage = defaultStorage,
  append = appendAudit,
  policy = evaluate,
  clock = () => new Date(),
  catalogueProducts = buildCatalogueMap,
  resolveOffer = platformResolve,
  listAuditEvents = listAudit,
  verifyAuditChain = verifyChain,
  approvalService: injectedApprovalService,
  requireApproval = true,
  env = process.env,
} = {}) {
  const router = Router();
  const timedPolicy = withPaymentDeadline(policy);
  const database = storage.db ?? (typeof storage.transaction === 'function' ? storage : null);
  const approvalService = injectedApprovalService ?? (database ? createApprovalService({
    database,
    append,
    policy: timedPolicy,
    catalogueProducts, resolveOffer,
    clock,
    env,
    getMandateFn: (id, tx, ownerId) => storage.getMandate(id, tx, ownerId),
    getProposalFn: (id, tx, ownerId) => storage.getProposal(id, tx, ownerId),
    getEvaluationFn: storage.getEvaluation ? (id, tx, ownerId) => storage.getEvaluation(id, tx, ownerId) : async () => null,
    listCapturedSkusFn: (id, tx, ownerId) => storage.listCapturedSkus(id, tx, ownerId),
    saveProposalFn: (proposal, tx) => storage.saveProposal(proposal, tx),
  }) : null);

  const attempts = database && requireApproval ? paymentAttempts({ database, append, approvalService, clock, env }) : null;
  const sandbox = paypal === defaultPaypal;
  const enabled = () => !!attempts && ready(env);
  const allowed = p => !sandbox || (enabled() && enrolled(p));
  const deps = { database, paypal, attempts, append, env };
  const resolveUserId = (req) => currentUserId() ?? req.auth?.user_id ?? null;

  const saveAndAudit = async (proposal, event) => {
    const transact = storage.transaction ?? storage.db?.transaction;
    if (typeof transact === 'function') {
      return transact(async (tx) => {
        await storage.saveProposal(proposal, tx);
        await append(event, tx);
      });
    }
    await storage.saveProposal(proposal);
    await append(event);
  };

  function handleApprovalError(res, error) {
    if (error instanceof ApprovalError || error?.code === 'APPROVAL_SIGNING_NOT_CONFIGURED') {
      const payload = { error: { code: error.code, message: error.message } };
      if (error.details) Object.assign(payload, error.details);
      return res.status(error.status ?? 409).json(payload);
    }
    throw error;
  }

  router.post('/proposals/:id/approvals', asyncHandler(async (req, res) => {
    const params = paramSchema.safeParse(req.params);
    const body = createApprovalBodySchema.safeParse(req.body ?? {});
    if (!params.success || !body.success) return failValidation();
    if (!approvalService) return res.status(503).json({ error: { code: 'APPROVAL_SERVICE_UNAVAILABLE', message: 'Approval storage is not configured.' } });
    const userId = resolveUserId(req);
    if (!userId) return res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to approve a purchase.' } });
    try {
      const approval = await approvalService.createApproval({
        proposalId: params.data.id,
        userId,
        ttlOverrideMs: body.data.ttl_seconds ? body.data.ttl_seconds * 1000 : undefined,
      });
      return res.status(201).json({ approval });
    } catch (error) {
      return handleApprovalError(res, error);
    }
  }));

  router.get('/proposals/:id/approvals', asyncHandler(async (req, res) => {
    const params = paramSchema.safeParse(req.params);
    if (!params.success) return failValidation();
    if (!approvalService) return res.status(503).json({ error: { code: 'APPROVAL_SERVICE_UNAVAILABLE', message: 'Approval storage is not configured.' } });
    const userId = resolveUserId(req);
    if (!userId) return res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    const approvals = await approvalService.listApprovalsForProposal(params.data.id, userId);
    return res.json({ approvals });
  }));

  router.get('/approvals/:approvalId', asyncHandler(async (req, res) => {
    const params = approvalParamSchema.safeParse(req.params);
    if (!params.success) return failValidation();
    if (!approvalService) return res.status(503).json({ error: { code: 'APPROVAL_SERVICE_UNAVAILABLE', message: 'Approval storage is not configured.' } });
    const userId = resolveUserId(req);
    if (!userId) return res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    const approval = await approvalService.getApproval(params.data.approvalId, userId);
    if (!approval) return res.status(404).json({ error: { code: 'APPROVAL_NOT_FOUND', message: 'Purchase approval was not found.' } });
    return res.json({ approval });
  }));

  router.post('/approvals/:approvalId/revoke', asyncHandler(async (req, res) => {
    const params = approvalParamSchema.safeParse(req.params);
    if (!params.success || !z.object({}).strict().safeParse(req.body ?? {}).success) return failValidation();
    if (!approvalService) return res.status(503).json({ error: { code: 'APPROVAL_SERVICE_UNAVAILABLE', message: 'Approval storage is not configured.' } });
    const userId = resolveUserId(req);
    if (!userId) return res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    try {
      const approval = await approvalService.revokeApproval({ approvalId: params.data.approvalId, userId });
      return res.json({ approval });
    } catch (error) {
      return handleApprovalError(res, error);
    }
  }));

  router.get('/proposals/:id/receipt', asyncHandler(async (req, res) => {
    const params = paramSchema.safeParse(req.params);
    if (!params.success) return failValidation();
    const proposal = await storage.getProposal(params.data.id);
    if (!proposal) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Proposal not found' } });
    if (proposal.financial_review || proposal.status === 'PAYMENT_REVIEW') return res.status(409).json({ status: 'RECONCILIATION_REQUIRED' });
    if (proposal.status !== 'CAPTURED') return res.status(409).json({ error: { code: 'NOT_CAPTURED', message: 'Receipt is available after capture.' } });
    const observation = proposal.payment_observation ?? {};
    const [events, chain] = await Promise.all([listAuditEvents({ proposal_id: proposal.proposal_id }), verifyAuditChain()]);
    const capture = proposal.capture ?? {};
    const record = sandbox && proposal.sandbox_only && database
      ? (await database.query(`SELECT provider_state, reconciliation_pending, financial_discrepancy, refunded_cents
          FROM checkout_idempotency WHERE owner_id=$1 AND paypal_order_id=$2`,
        [proposal.owner_id, proposal.paypal_order_id])).rows[0] : null;
    if (record?.financial_discrepancy || record?.reconciliation_pending.length)
      return res.status(409).json({ status: 'RECONCILIATION_REQUIRED', provider_state: record.provider_state });
    const providerState = record?.provider_state ?? proposal.payment_status;
    return res.json({ proposal_id: proposal.proposal_id, provider_state: providerState,
      status: providerState && providerState !== 'COMPLETED' ? providerState : proposal.status,
      refunded_cents: record ? Number(record.refunded_cents) : proposal.refunded_cents,
      simulated: proposal.payment_mode === 'sandbox_simulation',
      disclosure: proposal.payment_mode === 'sandbox_simulation'
        ? `PayPal sandbox simulation. MandateGuard created a sandbox order for this product. Nothing is purchased from ${observation.domain ?? proposal.sandbox_listing?.domain ?? 'the store'} and no real money moves.`
        : 'PayPal sandbox payment for the MandateGuard demo store. No real purchase or shipment happens.',
      product: { title: observation.title ?? proposal.sandbox_listing?.title ?? proposal.items?.[0]?.name,
        url: observation.url ?? proposal.sandbox_listing?.url, domain: observation.domain ?? proposal.sandbox_listing?.domain,
        price_cents: observation.price_cents ?? proposal.total_cents, currency: proposal.currency, source: observation.source ?? 'curated' },
      paypal: { order_id: proposal.paypal_order_id, capture_id: capture.id ?? null,
        amount: capture.amount?.value ?? (proposal.total_cents / 100).toFixed(2) },
      checks: proposal.capture_checks ?? [], audit: { chain_ok: chain.ok, events_count: events.length },
      created_at: proposal.created_at, captured_at: proposal.captured_at ?? capture.create_time ?? new Date().toISOString() });
  }));

  function paypalSandboxConfigured() {
    try { return new URL(config.PAYPAL_BASE_URL).hostname === 'api-m.sandbox.paypal.com'; }
    catch { return false; }
  }

  async function evaluateStored(proposal, mandate, now, capturedSkus) {
    const allProducts = catalogueProducts();
    const involved = (proposal.items ?? []).map((item) => allProducts.get(item.sku)).filter(Boolean);
    if (involved.length !== proposal.items?.length || proposal.evidence?.catalogue_hash !== fingerprint(involved)) {
      return { decision: 'BLOCK', reasons: [{ code: 'CATALOGUE_CHANGED', severity: 'BLOCK', source: 'deterministic', message: 'Stored catalogue evidence no longer matches current catalogue' }], checks: [] };
    }
    const extractions = proposal.evidence?.extractions ?? {};
    const flags = proposal.evidence?.sanitize_flags ?? {};
    const trustedCatalogue = new Map(allProducts);
    for (const product of involved) trustedCatalogue.set(product.product_id, product);
    return evaluatePurchase({
      resolveOffer, executor: database ?? undefined,
      mandate, proposal, catalogue: trustedCatalogue,
      extractions: new Map(Object.entries(extractions)),
      sanitizeFlags: new Map(Object.entries(flags)),
      captured: (capturedSkus ?? await storage.listCapturedSkus(mandate.mandate_id)).map((sku) => ({ mandate_id: mandate.mandate_id, sku })),
      now,
    }, timedPolicy);
  }

  // Re-read current registry heads after token acquisition, immediately before a payment POST.
  async function prepareDispatch(proposal, mandate, { approval, capturedSkus } = {}) {
    const captured = capturedSkus ?? await storage.listCapturedSkus(mandate.mandate_id);
    let end = Infinity;
    const beforeDispatch = async (reservedEnd = Infinity, finalTransaction) => {
      end = Math.min(end, reservedEnd);
      const now = clock();
      if (!(now.getTime() < end)) throw new PaymentAuthorizationExpired();
      const decision = await evaluateStored(proposal, mandate, now, captured);
      if (decision.decision !== 'ALLOW' || !allowed(proposal) || handoffOnly(proposal)) throw new PaymentAuthorizationExpired();
      end = Math.min(end, authorizationDeadline(decision, approval));
      if (finalTransaction) end = Math.min(end, await finalTransaction());
      // The transaction has committed. Check now and again at the transport boundary.
      return dispatchGuard(clock, end);
    };
    await beforeDispatch();
    return beforeDispatch;
  }

  async function rejectDispatch(res, proposal, error, operation) {
    await append({ actor: 'system', event_type: 'PAYMENT_AUTHORIZATION_REJECTED',
      mandate_id: proposal.mandate_id, proposal_id: proposal.proposal_id,
      payload: { operation, error_code: error.code, provider_request_sent: false } });
    return res.status(409).json({ error: { code: error.code, message: error.message } });
  }

  async function paymentResult(res, proposal, attempt) {
    try {
      const result = await reconcile(deps, proposal, undefined, attempt);
      return res.json({ ...result, status: result.status === 'COMPLETED' ? 'CAPTURED' :
        result.status === 'APPROVED' ? 'CAPTURE_PENDING' : result.status });
    } catch {
      return res.status(202).json({ status: 'RECONCILIATION_REQUIRED' });
    }
  }

  // A return URL is only a navigation hint. This endpoint can read and reconcile,
  // but never creates an order or dispatches a capture.
  router.post('/proposals/:id/payment-status', asyncHandler(async (req, res) => {
    const p = await storage.getProposal(req.params.id);
    if (!p || !resolveUserId(req) || p.owner_id !== resolveUserId(req)) return res.sendStatus(404);
    if (!enabled() || p.source !== 'protected' || !p.sandbox_only || p.merchant_id !== 'demo:store')
      return res.json({ status: 'UNAVAILABLE' });
    const { rows } = await database.query(`SELECT provider_state, order_phase, capture_phase, approval_id, idempotency_id, paypal_order_id FROM checkout_idempotency
      WHERE proposal_id=$1 AND owner_id=$2 AND status <> 'FAILED'`, [p.proposal_id, p.owner_id]);
    const attempt = rows[0];
    const summary = { total: p.payable_total_cents, variant: p.items[0].variant,
      sku: p.items[0].sku, paypal_order_id: p.paypal_order_id };
    if (!attempt) return res.json({ ...summary, status: enrolled(p) && p.status === 'ALLOWED' ? 'READY' : 'UNAVAILABLE' });
    // Finish a previously received order without another provider write.
    if (attempt.order_phase === 'RECEIVED' && p.status === 'ALLOWED') {
      await approvalService.finalizeConsumptionSuccess({ approvalId: attempt.approval_id, userId: p.owner_id,
        idempotencyId: attempt.idempotency_id, proposal: p, orderId: attempt.paypal_order_id,
        responseBody: { paypal_order_id: attempt.paypal_order_id, approval_id: attempt.approval_id } });
      return res.json({ ...summary, status: 'ORDER_PENDING' });
    }
    if (attempt.order_phase !== 'CONFIRMED') return res.json({ ...summary, status: 'ORDER_PENDING' });
    if (['CAPTURE_PENDING','CAPTURED','PAYMENT_REVIEW'].includes(p.status)) {
      try {
        const result = await reconcile(deps, p);
        return res.json({ ...summary, ...result, status: result.status === 'APPROVED' ? 'PENDING' : result.status });
      } catch { return res.json({ ...summary, status: 'RECONCILIATION_REQUIRED', provider_state: attempt.provider_state }); }
    }
    if (!enrolled(p) || p.status !== 'ORDER_CREATED') return res.json({ status: 'UNAVAILABLE' });
    const order = await paypal.getOrder(p.paypal_order_id);
    if (order.intent !== 'CAPTURE' || !['CREATED','PAYER_ACTION_REQUIRED','APPROVED'].includes(order.status)
      || !matchesOrder({ ...order, status: 'APPROVED' }, p, env.PAYPAL_BUSINESS_EMAIL)) return res.json({ status: 'FAILED' });
    return res.json({ ...summary, status: order.status === 'APPROVED' ? 'APPROVED' : 'AWAITING_BUYER',
      approve_url: buyerLink(order) });
  }));

  router.get('/config/public', asyncHandler(async (req, res) => {
    if (!z.object({}).strict().safeParse(req.query).success) return failValidation();
    return res.json({ paypal_client_id: '', sandbox_enabled: enabled(), currency: 'USD' });
  }));

  router.post('/proposals/:id/checkout', asyncHandler(async (req, res) => {
    const params = paramSchema.safeParse(req.params);
    const body = checkoutBodySchema.safeParse(req.body ?? {});
    if (!params.success || !body.success) return failValidation();

    const headerKey = req.get?.('idempotency-key')?.trim();
    const bodyKey = body.data.idempotency_key;
    if (headerKey && bodyKey && headerKey !== bodyKey) {
      return failValidation('Idempotency-Key header and body idempotency_key must match.');
    }
    const suppliedKey = headerKey || bodyKey || (body.data.approval_id ? 'approval:' + body.data.approval_id : null);
    if (suppliedKey && suppliedKey.length > 128) {
      return failValidation('Idempotency-Key must be at most 128 characters.');
    }
    const userId = resolveUserId(req);

    // Check idempotency key replay before rejecting on proposal status change
    // so repeating the exact same checkout request returns the original result.
    if (approvalService && database && userId && suppliedKey) {
      const prior = await database.query(
        'SELECT * FROM checkout_idempotency WHERE owner_id=$1 AND idempotency_key=$2',
        [userId, suppliedKey],
      );
      if (prior.rowCount) {
        const record = prior.rows[0];
        const proposalForFingerprint = await storage.getProposal(params.data.id);
        const fingerprintNow = fingerprintCheckoutRequest({
          proposalId: params.data.id,
          approvalId: body.data.approval_id ?? null,
          userId,
          items: proposalForFingerprint?.items ?? null,
          termsHash: record.order_phase && proposalForFingerprint
            ? purchaseTerms(proposalForFingerprint, env.PAYPAL_BUSINESS_EMAIL) : undefined,
          totalCents: proposalForFingerprint?.total_cents ?? null,
          currency: proposalForFingerprint?.currency ?? null,
        });
        if (record.proposal_id !== params.data.id
          || (record.approval_id ?? null) !== (body.data.approval_id ?? null)
          || record.request_fingerprint.trim() !== fingerprintNow) {
          return res.status(409).json({ error: { code: 'IDEMPOTENCY_KEY_REUSED', message: 'This idempotency key was already used with a different checkout request.' } });
        }
        if (record.status === 'STARTED' && record.order_phase === 'RECEIVED' && attempts) {
          const responseBody = { paypal_order_id: record.paypal_order_id, approval_id: record.approval_id, idempotency_key: suppliedKey };
          try {
            await approvalService.finalizeConsumptionSuccess({ approvalId: record.approval_id, userId,
              idempotencyId: record.idempotency_id, proposal: proposalForFingerprint, orderId: record.paypal_order_id, responseBody });
            return res.status(201).json({ ...responseBody, idempotent_replay: true });
          } catch (error) { return handleApprovalError(res, error); }
        }
        if (record.status === 'STARTED' && record.order_phase === 'RESERVED' && attempts) {
          const released = await approvalService.recordConsumptionFailure({ approvalId: record.approval_id, userId,
            idempotencyId: record.idempotency_id, proposal: proposalForFingerprint, unsentKey: suppliedKey,
            abandoned: true, errorCode: 'CHECKOUT_INTERRUPTED', errorMessage: 'Checkout interrupted before dispatch. Approve again.' });
          if (released) return res.status(409).json({ error: { code: 'CHECKOUT_INTERRUPTED',
            message: 'Checkout interrupted before dispatch. Approve again.' } });
        }
        if (record.status === 'ORDER_CREATED' || record.status === 'COMPLETED') {
          return res.status(record.response_status ?? 200).json({ ...(record.response_body ?? { paypal_order_id: record.paypal_order_id }), idempotent_replay: true });
        }
        if (record.status === 'FAILED') {
          return res.status(record.response_status ?? 502).json(record.response_body ?? { error: { code: record.error_code ?? 'CHECKOUT_FAILED', message: record.error_message ?? 'Checkout failed.' } });
        }
        return res.status(409).json({ error: { code: 'CHECKOUT_IN_PROGRESS', message: 'A checkout request with this idempotency key is already in progress.' }, status: record.status });
      }
    }

    const proposal = await storage.getProposal(params.data.id);
    if (!proposal) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Proposal not found' } });
    if (proposal.status !== 'ALLOWED' || proposal.source !== 'protected') {
      return res.status(409).json({ error: { code: 'PROPOSAL_NOT_CHECKOUTABLE', message: 'Only an allowed protected proposal can be checked out' } });
    }
    const now = clock();
    if (handoffOnly(proposal)) return res.status(409).json({ error: { code: 'EXTERNAL_HANDOFF_ONLY', message: 'Open this listing at the retailer.' } });

    if (!allowed(proposal)) return res.status(409).json({ error: { code: 'SANDBOX_DISABLED', message: 'Sandbox payment execution is disabled.' } });
    const approvalId = body.data.approval_id ?? null;
    if (requireApproval && approvalService) {
      if (!userId) return res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
      if (!approvalId) {
        return res.status(409).json({ error: { code: 'APPROVAL_REQUIRED', message: 'Explicit purchase approval is required before checkout.' } });
      }
      let validated;
      try {
        validated = await approvalService.revalidateApproval({ approvalId, userId, proposalId: proposal.proposal_id, now });
      } catch (error) {
        return handleApprovalError(res, error);
      }
      const idempotencyKey = suppliedKey ?? `approval:${approvalId}`;
      const requestFingerprint = fingerprintCheckoutRequest({
        proposalId: proposal.proposal_id,
        approvalId,
        userId,
        items: validated.proposal.items,
        termsHash: purchaseTerms(validated.proposal, env.PAYPAL_BUSINESS_EMAIL),
        totalCents: validated.proposal.total_cents,
        currency: validated.proposal.currency,
      });
      let reservation;
      try {
        reservation = await approvalService.reserveConsumptionAndIdempotency({
          approvalId,
          userId,
          proposalId: proposal.proposal_id,
          idempotencyKey,
          requestFingerprint,
        });
      } catch (error) {
        return handleApprovalError(res, error);
      }
      if (reservation.replayed) {
        const record = reservation.idempotency;
        if (record.status === 'ORDER_CREATED' || record.status === 'COMPLETED') {
          return res.status(record.response_status ?? 200).json({ ...(record.response_body ?? { paypal_order_id: record.paypal_order_id }), idempotent_replay: true });
        }
        if (record.status === 'FAILED') {
          return res.status(record.response_status ?? 502).json(record.response_body ?? { error: { code: record.error_code ?? 'CHECKOUT_FAILED', message: record.error_message ?? 'Checkout failed.' } });
        }
        return res.status(409).json({ error: { code: 'CHECKOUT_IN_PROGRESS', message: 'A checkout request with this idempotency key is already in progress.' }, status: record.status });
      }

      // Perform the external payment-provider call strictly outside any PostgreSQL lock/transaction.
      let order;
      let preparing = true;
      try {
        const check = await prepareDispatch(validated.proposal, validated.mandate, { approval: validated.approval });
        const id = reservation.idempotency.idempotency_id;
        const reservedEnd = attempts ? await attempts.checkout(validated.proposal, userId, id, true) : Infinity;
        if (attempts) dispatchGuard(clock, reservedEnd);
        const beforeDispatch = attempts
          ? () => check(reservedEnd, () => attempts.checkout(validated.proposal, userId, id, false))
          : check;
        preparing = false;
        order = await paypal.createOrder({
          proposal_id: validated.proposal.proposal_id,
          items: validated.proposal.items,
          currency: validated.proposal.currency,
          mode: sandbox ? 'redirect' : 'sdk',
          sandbox_demo_payment: validated.proposal.sandbox_demo_payment === true,
          payment_mode: validated.proposal.payment_mode,
          domain: validated.proposal.payment_observation?.domain ?? validated.proposal.sandbox_listing?.domain,
          title: sandbox ? validated.proposal.items[0].sku + ' · ' + validated.proposal.items[0].variant : validated.proposal.payment_observation?.title ?? validated.proposal.sandbox_listing?.title,
          payee_email: env.PAYPAL_BUSINESS_EMAIL || undefined,
          demo_store_order: validated.proposal.payment_mode === 'store_checkout',
          merchant_name: validated.proposal.sandbox_listing?.merchant_name ?? validated.proposal.merchant_name
            ?? getMerchants().find((merchant) => merchant.merchant_id === validated.proposal.merchant_id)?.name ?? 'MandateGuard Demo Store',
          idempotency_key: attempts ? 'order_' + id : idempotencyKey,
        }, beforeDispatch);
        if (attempts) await attempts.received(userId, id, order?.id);
      } catch (error) {
        if (error instanceof PaymentAuthorizationExpired) {
          await approvalService.recordConsumptionFailure({
            approvalId, userId, idempotencyId: reservation.idempotency.idempotency_id,
            proposal: validated.proposal, errorCode: error.code, errorMessage: error.message,
            ambiguous: false, unsentKey: idempotencyKey,
          });
          return res.status(409).json({ error: { code: error.code, message: error.message } });
        }
        const unsent = preparing || error?.paymentOutcome === 'unsent';
        const ambiguous = !unsent && error?.paymentOutcome !== 'rejected';
        const errorCode = error?.name === 'PayPalError' ? 'PAYPAL_ERROR' : 'CHECKOUT_PROVIDER_ERROR';
        const errorMessage = ambiguous
          ? 'The provider outcome is unknown. This purchase remains reserved for reconciliation.'
          : 'The payment provider could not create the order.';
        await approvalService.recordConsumptionFailure({
          approvalId,
          userId,
          idempotencyId: reservation.idempotency.idempotency_id,
          proposal: validated.proposal,
          errorCode,
          errorMessage,
          ambiguous,
          idempotencyKey,
          ...(unsent ? { unsentKey: idempotencyKey } : {}),
        });
        if (error instanceof ApprovalError) return handleApprovalError(res, error);
        error.paypalCurrency = validated.proposal.currency;
        throw error;
      }

      const responseBody = { ...(order.approve_url ? { approve_url: order.approve_url } : {}), paypal_order_id: order.id, approval_id: approvalId, idempotency_key: idempotencyKey };
      try {
        await approvalService.finalizeConsumptionSuccess({
          approvalId, userId, idempotencyId: reservation.idempotency.idempotency_id,
          proposal: validated.proposal, orderId: order.id, responseBody, responseStatus: 201,
        });
      } catch (error) { return handleApprovalError(res, error); }
      return res.status(201).json(responseBody);
    }

    const mandate = await storage.getMandate(proposal.mandate_id);
    if (!mandate) return res.status(409).json({ error: { code: 'MANDATE_NOT_FOUND', message: 'Mandate not found' } });
    const decision = await evaluateStored(proposal, mandate, now);
    if (decision.decision !== 'ALLOW') return res.status(409).json({ error: { code: 'POLICY_REJECTED', message: 'Policy re-evaluation rejected checkout' }, decision });
    let order;
    try {
      const beforeDispatch = await prepareDispatch(proposal, mandate);
      order = await paypal.createOrder({ proposal_id: proposal.proposal_id, items: proposal.items, currency: proposal.currency,
        mode: 'sdk', sandbox_demo_payment: proposal.sandbox_demo_payment === true, payment_mode: proposal.payment_mode,
        domain: proposal.payment_observation?.domain ?? proposal.sandbox_listing?.domain,
        title: proposal.payment_observation?.title ?? proposal.sandbox_listing?.title,
        payee_email: config.PAYPAL_BUSINESS_EMAIL || undefined,
        demo_store_order: proposal.payment_mode === 'store_checkout', merchant_name: proposal.sandbox_listing?.merchant_name ?? proposal.merchant_name
          ?? getMerchants().find((merchant) => merchant.merchant_id === proposal.merchant_id)?.name ?? 'MandateGuard Demo Store' }, beforeDispatch);
    } catch (error) {
      if (error instanceof PaymentAuthorizationExpired) return rejectDispatch(res, proposal, error, 'checkout');
      error.paypalCurrency = proposal.currency;
      throw error;
    }
    const updated = { ...proposal, status: 'ORDER_CREATED', paypal_order_id: order.id };
    await saveAndAudit(updated, { actor: 'system', event_type: 'ORDER_CREATED', mandate_id: proposal.mandate_id, proposal_id: proposal.proposal_id,
      payload: { paypal_order_id: order.id, sandbox_demo_payment: proposal.sandbox_demo_payment === true, simulated: proposal.payment_mode === 'sandbox_simulation' } });
    return res.status(201).json({ paypal_order_id: order.id });
  }));

  router.post('/proposals/:id/capture', asyncHandler(async (req, res) => {
    const params = paramSchema.safeParse(req.params);
    const body = captureBodySchema.safeParse(req.body);
    if (!params.success || !body.success) return failValidation();
    const proposal = await storage.getProposal(params.data.id);
    if (!proposal) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Proposal not found' } });
    if ((proposal.payment_mode === 'sandbox_simulation' || proposal.sandbox_demo_payment) && !paypalSandboxConfigured()) return res.status(409).json({ error: { code: 'SANDBOX_ONLY', message: 'Simulated payments are available only in PayPal Sandbox.' } });
    if (proposal.source !== 'protected') return res.status(409).json({ error: { code: 'PROPOSAL_NOT_CHECKOUTABLE', message: 'Naive proposals cannot be captured' } });
    const owner = resolveUserId(req);
    if (attempts && (!owner || owner !== proposal.owner_id)) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    if (proposal.paypal_order_id !== body.data.order_id) {
      return res.status(409).json({ error: { code: 'ORDER_ID_MISMATCH', message: 'Order id does not match proposal' } });
    }
    if (sandbox && ['CAPTURE_PENDING','CAPTURED','PAYMENT_REVIEW'].includes(proposal.status) && enabled() && proposal.sandbox_only && proposal.merchant_id === 'demo:store') {
      return paymentResult(res, proposal);
    }
    if (sandbox && (proposal.financial_review || proposal.payment_status)) return res.json({ status: proposal.financial_review ? 'RECONCILIATION_REQUIRED' : proposal.payment_status });
    if (proposal.status === 'CAPTURED') return res.json({ status: 'CAPTURED', checks: proposal.capture_checks ?? [], capture: proposal.capture ?? null });
    if (!['ORDER_CREATED', 'CAPTURE_PENDING'].includes(proposal.status)) {
      return res.status(409).json({ error: { code: 'INVALID_PROPOSAL_STATE', message: 'Proposal is not ready for capture' }, status: proposal.status });
    }

    if (handoffOnly(proposal)) return res.status(409).json({ error: { code: 'EXTERNAL_HANDOFF_ONLY' } });
    if (!allowed(proposal)) return res.status(409).json({ error: { code: 'SANDBOX_DISABLED' } });
    const order = await paypal.getOrder(body.data.order_id);
    if (attempts && proposal.status === 'CAPTURE_PENDING') {
      if (order.status !== 'COMPLETED') return res.status(409).json({ status: 'CAPTURE_PENDING', capture: null });
      try { return res.json(await attempts.complete(proposal, owner, order)); }
      catch (error) { return handleApprovalError(res, error); }
    }
    const unit = order.purchase_units?.[0] ?? {};
    if (proposal.status === 'CAPTURE_PENDING' && order.status === 'COMPLETED') {
      const amountCents = (() => { try { return toCents(unit.amount?.value); } catch { return NaN; } })();
      if (order.id !== proposal.paypal_order_id || amountCents !== proposal.total_cents || unit.amount?.currency_code !== proposal.currency) {
        return res.status(409).json({ error: { code: 'RECONCILIATION_FAILED', message: 'Completed PayPal order does not match stored proposal' }, status: proposal.status });
      }
      const capture = unit.payments?.captures?.[0] ?? null;
      const reconciledChecks = Array.isArray(proposal.capture_checks) && proposal.capture_checks.length === 12
        ? proposal.capture_checks : [{ id: 'RECONCILED', passed: true, detail: 'Completed order reconciled from PayPal' }];
      const finalized = { ...proposal, status: 'CAPTURED', capture, capture_checks: reconciledChecks,
        captured_at: capture?.create_time ?? clock().toISOString() };
      await saveAndAudit(finalized, { actor: 'system', event_type: 'PAYMENT_CAPTURED', mandate_id: proposal.mandate_id, proposal_id: proposal.proposal_id,
        payload: { capture_id: capture?.id ?? null, reconciled: true, simulated: proposal.payment_mode === 'sandbox_simulation' } });
      if (database) {
        await database.query("UPDATE checkout_idempotency SET status='COMPLETED', updated_at=$1 WHERE proposal_id=$2 AND paypal_order_id=$3",
          [clock().toISOString(), proposal.proposal_id, proposal.paypal_order_id]).catch(() => undefined);
      }
      return res.json({ status: 'CAPTURED', checks: finalized.capture_checks, capture });
    }

    const mandate = await storage.getMandate(proposal.mandate_id);
    if (!mandate) return res.status(409).json({ error: { code: 'MANDATE_NOT_FOUND', message: 'Mandate not found' } });
    const now = clock();
    const policyDecision = await evaluateStored(proposal, mandate, now);
    const capturedSkus = await storage.listCapturedSkus(mandate.mandate_id);
    const alreadyCaptured = (proposal.items ?? []).some((item) => capturedSkus.includes(item.sku));
    const verifiedProposal = proposal.status === 'CAPTURE_PENDING' ? { ...proposal, status: 'ORDER_CREATED' } : proposal;
    const verification = verifyBeforeCapture({
      proposal: verifiedProposal, mandate, order, businessEmail: env.PAYPAL_BUSINESS_EMAIL,
      alreadyCaptured, policyDecision: policyDecision.decision, now,
      paymentMode: (proposal.payment_observation?.checkout_mode ?? proposal.checkout_mode) === 'gateway' ? 'store_checkout' : 'sandbox_simulation',
    });
    if ((sandbox && order.intent !== 'CAPTURE') || (attempts && !matchesOrder(order, proposal, env.PAYPAL_BUSINESS_EMAIL))) {
      verification.ok = false;
      verification.checks.push({ id: 'ORDER_BINDING', passed: false, detail: 'Order or required payee mismatch' });
    }
    await append({ actor: 'system', event_type: 'VERIFICATION_RESULT', mandate_id: proposal.mandate_id, proposal_id: proposal.proposal_id,
      payload: { ok: verification.ok, checks: verification.checks, policy_decision: policyDecision.decision } });
    if (!verification.ok) return res.status(409).json({ error: { code: 'VERIFICATION_FAILED', message: 'Capture verification failed' }, status: proposal.status, checks: verification.checks, policy: policyDecision });

    let beforeDispatch;
    try {
      beforeDispatch = await prepareDispatch(proposal, mandate, { capturedSkus });
    } catch (error) {
      if (error instanceof PaymentAuthorizationExpired) return rejectDispatch(res, proposal, error, 'capture');
      throw error;
    }
    // Pending is reconciliation-only, including for injected non-PostgreSQL adapters.
    if (proposal.status === 'CAPTURE_PENDING') return res.status(409).json({ status: 'CAPTURE_PENDING', capture: null });
    if (attempts) {
      const attempt = await attempts.reserve(proposal, owner);
      if (!attempt) return res.status(409).json({ status: 'CAPTURE_PENDING', capture: null });
      let pending;
      try {
        const reserved = await attempts.dispatch(proposal, owner, attempt, true, verification.checks);
        pending = reserved.pending;
        dispatchGuard(clock, reserved.end);
        const response = await paypal.captureOrder(proposal.paypal_order_id, 'capture_' + proposal.proposal_id, () =>
          beforeDispatch(reserved.end, async () => (await attempts.dispatch(pending, owner, attempt, false)).end));
        // A returned identifier is a binding for later reads, never proof of payment.
        const captureId = response?.purchase_units?.[0]?.payments?.captures?.[0]?.id;
        if (sandbox && typeof captureId === 'string' && /^[\w-]{1,128}$/.test(captureId)) {
          await database.query(`UPDATE checkout_idempotency SET provider_capture_id=$1
            WHERE capture_attempt=$2 AND owner_id=$3 AND paypal_order_id=$4
              AND capture_phase='DISPATCHING' AND provider_capture_id IS NULL`,
          [captureId, attempt, owner, proposal.paypal_order_id]);
        }
      } catch (error) {
        const outcome = !pending || error instanceof PaymentAuthorizationExpired ? 'unsent' : error.paymentOutcome;
        try { await attempts.failure(pending ?? proposal, owner, attempt, outcome); }
        catch (failure) { return handleApprovalError(res, failure); }
        if (error instanceof PaymentAuthorizationExpired) return rejectDispatch(res, proposal, error, 'capture');
        if (error instanceof ApprovalError) return handleApprovalError(res, error);
        if (!pending || ['unsent','rejected'].includes(outcome)) throw error;
      }
      if (sandbox) return paymentResult(res, pending, attempt);
      const completed = await paypal.getOrder(proposal.paypal_order_id);
      if (completed.status !== 'COMPLETED') return res.status(409).json({ status: 'CAPTURE_PENDING', capture: null });
      try { return res.json(await attempts.complete(pending, owner, completed, attempt)); }
      catch (error) { return handleApprovalError(res, error); }
    }
    // Injected storage adapters without the checkout ledger still need an exclusive win.
    const reserved = await storage.reserveCapture(proposal.proposal_id);
    if (!reserved) return res.status(409).json({ status: 'CAPTURE_PENDING', checks: verification.checks, capture: null });
    await storage.saveProposal({ ...proposal, status: 'CAPTURE_PENDING', capture_checks: verification.checks });

    try {
      await beforeDispatch();
      await paypal.captureOrder(proposal.paypal_order_id, `capture_${proposal.proposal_id}`, beforeDispatch);
    } catch (error) {
      // CAPTURE_PENDING has no attempt owner. A different request may already
      // have dispatched a capture, so only reconciliation can resolve it here.
      if (error instanceof PaymentAuthorizationExpired) return rejectDispatch(res, proposal, error, 'capture');
      if (error?.paymentOutcome !== 'ambiguous') {
        error.paypalCurrency = proposal.currency;
        throw error;
      }
      // Resolve a possible capture by reading the order, never by repeating the POST.
    }
    const completed = await paypal.getOrder(proposal.paypal_order_id);
    const completedUnit = completed.purchase_units?.[0] ?? {};
    let completedAmount;
    try { completedAmount = toCents(completedUnit.amount?.value); } catch { completedAmount = NaN; }
    if (completed.status !== 'COMPLETED' || completed.id !== proposal.paypal_order_id
      || completedAmount !== proposal.total_cents || completedUnit.amount?.currency_code !== proposal.currency) {
      return res.status(409).json({ error: { code: 'CAPTURE_NOT_CONFIRMED', message: 'PayPal did not confirm the expected completed amount' }, status: 'CAPTURE_PENDING', checks: verification.checks, capture: null });
    }
    const capture = completedUnit.payments?.captures?.[0] ?? null;
    const finalized = { ...proposal, status: 'CAPTURED', capture, capture_checks: verification.checks,
      captured_at: capture?.create_time ?? now.toISOString() };
    await saveAndAudit(finalized, { actor: 'system', event_type: 'PAYMENT_CAPTURED', mandate_id: proposal.mandate_id, proposal_id: proposal.proposal_id,
      payload: { capture_id: capture?.id ?? null, amount: fromCents(proposal.total_cents), currency: proposal.currency,
        sandbox_demo_payment: proposal.sandbox_demo_payment === true, simulated: proposal.payment_mode === 'sandbox_simulation' } });
    if (database) {
      await database.query("UPDATE checkout_idempotency SET status='COMPLETED', updated_at=$1 WHERE proposal_id=$2 AND paypal_order_id=$3",
        [now.toISOString(), proposal.proposal_id, proposal.paypal_order_id]).catch(() => undefined);
    }
    return res.json({ status: 'CAPTURED', checks: verification.checks, capture });
  }));

  return router;
}

const database = defaultStorage.db;
const attempts = paymentAttempts({ database, append: appendAudit, clock: () => new Date(), env: process.env });
export const paypalWebhook = webhook({ database, attempts, paypal: defaultPaypal, append: appendAudit, env: process.env });
export default createPaymentsRouter();
