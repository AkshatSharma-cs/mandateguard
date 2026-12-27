// server/src/paypal/client.js
import { checkOrigin, buyerLink } from './sandbox.js';
import { fromCents } from '../money.js';

export class PayPalError extends Error {
  constructor(message, { status, body, debugId } = {}) {
    super(message);
    this.name = 'PayPalError';
    this.status = status ?? null;
    this.body = body ?? null;
    this.debugId = debugId ?? null;
  }
}

let tokenCache = null;

function validAccessToken(token) {
  return typeof token === 'string' && token.trim().length > 0;
}

function baseUrl() {
  if (process.env.PAYPAL_SANDBOX_ENABLED !== 'true') throw new Error('Sandbox disabled');
  return checkOrigin(process.env);
}

async function parseBody(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function failIfNotOk(res, label) {
  if (res.ok) return parseBody(res);
  const body = await parseBody(res);
  throw new PayPalError(`PayPal ${label} failed with HTTP ${res.status}`, {
    status: res.status,
    body,
    debugId: res.headers.get('paypal-debug-id'),
  });
}

export async function getAccessToken() {
  baseUrl();
  const now = Date.now();
  const id = process.env.PAYPAL_CLIENT_ID;
  const secret = process.env.PAYPAL_CLIENT_SECRET;
  if (secret && tokenCache && tokenCache.client === id && validAccessToken(tokenCache.token) && now < tokenCache.expiresAt) return tokenCache.token;
  tokenCache = null;

  if (!id || !secret) throw new Error('PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET not set');

  const res = await fetch(`${baseUrl()}/v1/oauth2/token`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: 'grant_type=client_credentials',
  });
  const body = await failIfNotOk(res, 'token request');
  if (!validAccessToken(body?.access_token) || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
    throw new PayPalError('PayPal token response malformed', {
      status: res.status,
      body: null,
      debugId: res.headers.get('paypal-debug-id'),
    });
  }
  // Refresh 60 seconds before expiry.
  tokenCache = { client: id, token: body.access_token, expiresAt: now + (body.expires_in - 60) * 1000 };
  return tokenCache.token;
}

async function authedFetch(method, path, { headers = {}, body, beforeDispatch, attempt } = {}) {
  const token = await getAccessToken();
  const url = `${baseUrl()}${path}`;
  const options = {
    method,
    // A redirect must never replay a guarded payment POST without reauthorization.
    redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  // The awaited transaction may commit just before expiry. Sample again on this
  // stack, with no asynchronous work between the guard and the payment POST.
  const guard = beforeDispatch && await beforeDispatch();
  if (typeof guard === 'function') guard();
  if (attempt) attempt.dispatched = true;
  const res = await fetch(url, options);
  try {
    return await failIfNotOk(res, `${method} ${path.replace(/\/[A-Z0-9]{10,}/g, '/:id')}`);
  } catch (error) {
    // Only a complete, explicit refusal proves that the write did not succeed.
    if (attempt && error instanceof PayPalError && isDefinitiveRejection(error)) {
      attempt.rejected = true;
    }
    throw error;
  }
}

function isDefinitiveRejection({ status, body }) {
  if (typeof body?.message !== 'string' || !body.message.trim() || body.id || body.status) return false;
  // A duplicate invoice or a previously captured order can also produce 422.
  if (status === 422) return body.name === 'UNPROCESSABLE_ENTITY'
    && Array.isArray(body.details) && body.details.length > 0
    && body.details.every(detail => ['UNSUPPORTED_PAYEE_CURRENCY', 'CURRENCY_NOT_SUPPORTED',
      'AMOUNT_MISMATCH', 'ITEM_TOTAL_MISMATCH'].includes(detail?.issue));
  return (status === 400 && body.name === 'INVALID_REQUEST')
    || (status === 401 && body.name === 'AUTHENTICATION_FAILURE')
    || (status === 403 && body.name === 'NOT_AUTHORIZED');
}

async function paymentAttempt(send) {
  const attempt = { dispatched: false, rejected: false };
  try {
    return await send(attempt);
  } catch (cause) {
    const error = cause instanceof Error ? cause : new PayPalError('Payment request failed');
    error.paymentOutcome = !attempt.dispatched ? 'unsent' : attempt.rejected ? 'rejected' : 'ambiguous';
    throw error;
  }
}

export function createOrder(input, beforeDispatch) {
  return paymentAttempt(attempt => submitOrder(input, beforeDispatch, attempt));
}

async function submitOrder({ proposal_id, items, currency, mode, sandbox_demo_payment = false, payment_mode = 'store_checkout', domain, title, payee_email, demo_store_order = false, merchant_name, idempotency_key }, beforeDispatch, attempt) {
  if (!proposal_id) throw new Error('createOrder: proposal_id required');
  if (!Array.isArray(items) || items.length === 0) throw new Error('createOrder: items required');
  if (mode !== 'sdk' && mode !== 'redirect') throw new Error(`createOrder: invalid mode ${mode}`);

  let itemTotalCents = 0;
  const ppItems = items.map((it) => {
    if (!Number.isSafeInteger(it.quantity) || it.quantity < 1) {
      throw new Error(`createOrder: invalid quantity for ${it.sku}`);
    }
    itemTotalCents += it.unit_price_cents * it.quantity;
    return {
      name: `${payment_mode === 'sandbox_simulation' ? '' : sandbox_demo_payment ? 'Sandbox demo: ' : ''}${String(title ?? it.name).slice(0, 127)}`,
      sku: payment_mode === 'sandbox_simulation' ? String(it.observation_id ?? it.sku).slice(0, 12) : it.sku,
      quantity: String(it.quantity),
      unit_amount: { currency_code: currency, value: fromCents(it.unit_price_cents) },
      category: 'PHYSICAL_GOODS',
    };
  });
  const total = fromCents(itemTotalCents);

  const purchaseUnit = {
        ...(payee_email ? { payee: { email_address: payee_email } } : {}),
        reference_id: proposal_id,
        custom_id: proposal_id,
        invoice_id: proposal_id,
        description: payment_mode === 'sandbox_simulation'
          ? `SANDBOX SIMULATION (no purchase at ${String(domain ?? 'store')}): ${String(title ?? items[0].name)}`.slice(0, 127)
          : demo_store_order ? `MandateGuard demo store order (sandbox): ${String(items[0].name).slice(0, 80)} from ${String(merchant_name ?? 'MandateGuard Demo Store').slice(0, 40)}`.slice(0, 127) : undefined,
        amount: {
          currency_code: currency,
          value: total,
          breakdown: { item_total: { currency_code: currency, value: total },
            shipping: { currency_code: currency, value: '0.00' }, tax_total: { currency_code: currency, value: '0.00' } },
        },
        items: ppItems,
      };
  const body = {
    intent: 'CAPTURE',
    purchase_units: [purchaseUnit],
  };

  // The demo store is the merchant and its configured Sandbox business account receives this payment; no real purchase or shipment occurs.

  if (mode === 'redirect') {
    const appBase = (process.env.APP_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
    body.payment_source = {
      paypal: {
        experience_context: {
          return_url: `${appBase}/app/?payment=return&proposal=${encodeURIComponent(proposal_id)}`,
          cancel_url: `${appBase}/app/?payment=cancel&proposal=${encodeURIComponent(proposal_id)}`,
          user_action: 'PAY_NOW',
          shipping_preference: 'NO_SHIPPING',
        },
      },
    };
  }

  const data = await authedFetch('POST', '/v2/checkout/orders', {
    beforeDispatch, attempt,
    headers: { 'PayPal-Request-Id': String(idempotency_key ?? ('create_' + proposal_id)).slice(0, 108) },
    body,
  });

  if (typeof data?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(data.id) || data.error
    || !['CREATED', 'PAYER_ACTION_REQUIRED', 'APPROVED'].includes(data.status)) {
    throw new PayPalError('PayPal did not confirm order creation');
  }
  return { id: data.id, status: data.status, approve_url: buyerLink(data) };
}

export async function getOrder(order_id) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(order_id)) throw new Error('Invalid order identifier');
  return authedFetch('GET', `/v2/checkout/orders/${encodeURIComponent(order_id)}`);
}

export async function captureOrder(order_id, request_id, beforeDispatch) {
  return paymentAttempt(async attempt => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(order_id) || !request_id) throw new Error('Invalid capture request');
    const data = await authedFetch('POST', `/v2/checkout/orders/${encodeURIComponent(order_id)}/capture`, {
      beforeDispatch, attempt,
      headers: { 'PayPal-Request-Id': request_id },
      body: {},
    });
    if (data?.id !== order_id || data.status !== 'COMPLETED') {
      throw new PayPalError('PayPal did not confirm capture');
    }
    return data;
  });
}

export function getCapture(id) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid capture identifier');
  return authedFetch('GET', '/v2/payments/captures/' + id);
}

export function getRefund(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid refund identifier');
  return authedFetch('GET', '/v2/payments/refunds/' + id);
}

export async function verifyWebhook(event, headers) {
  const webhook_id = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhook_id) throw new Error('Webhook verification unavailable');
  const result = await authedFetch('POST', '/v1/notifications/verify-webhook-signature', {
    body: { ...headers, webhook_id, webhook_event: event },
  });
  return result?.verification_status === 'SUCCESS';
}
