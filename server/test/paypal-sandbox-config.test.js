import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { ready, origin, buyerLink } from '../src/paypal/sandbox.js';
import { webhook } from '../src/paypal/webhook.js';
import { matchesFinancialTerms } from '../src/payments/attempts.js';
import { getAccessToken } from '../src/paypal/client.js';
import { enrolled, inventory, demoTerms } from '../src/catalogue/demo.js';

const env = { PAYPAL_SANDBOX_ENABLED: 'true', PAYPAL_CLIENT_ID: 'fixture', PAYPAL_CLIENT_SECRET: 'fixture',
  PAYPAL_WEBHOOK_ID: 'fixture', APP_BASE_URL: 'http://localhost:3000', PAYPAL_BUSINESS_EMAIL: 'store@example.invalid',
  APPROVAL_HMAC_SECRET: 'x'.repeat(32) };

test('Sandbox requires complete configuration and explicit opt-in', () => {
  assert.equal(ready(env), true);
  for (const key of Object.keys(env)) assert.ok(!ready({ ...env, [key]: undefined }), key);
  assert.ok(!ready({ ...env, APP_BASE_URL: 'http://example.org' }));
});

test('production startup and client reject alternate origins even outside demo mode', async t => {
  const old = { ...process.env };
  t.after(() => { process.env = old; });
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected request'); });
  for (const url of ['https://api-m.paypal.com', origin + '/', origin + ':443', origin + '.invalid', origin + '@example.org']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import("./server/src/config.js")'], {
      encoding: 'utf8', env: { ...process.env, ...env, NODE_ENV: 'production', DEMO_MODE: 'false',
        DATABASE_URL: 'postgresql://example.invalid/test', PGSSLMODE: 'verify-full', PAYPAL_BASE_URL: url },
    });
    assert.notEqual(child.status, 0);
    assert.ok(child.stderr.includes('requires PayPal Sandbox'));
    Object.assign(process.env, env, { PAYPAL_BASE_URL: url });
    await assert.rejects(getAccessToken(), /Sandbox/);
  }
  process.env.PAYPAL_SANDBOX_ENABLED = 'false';
  await assert.rejects(getAccessToken(), /disabled/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('buyer approval stays on Sandbox and binds exactly one order', () => {
  for (const href of ['https://www.paypal.com/checkoutnow?token=A',
    'https://www.sandbox.paypal.com/checkoutnow?token=B', 'https://www.sandbox.paypal.com/checkoutnow?token=A&token=B'])
    assert.throws(() => buyerLink({ id: 'A', links: [{ rel: 'approve', href }] }));
});

test('only enrolled demo inventory has confirmed charges', () => {
  const [item] = inventory();
  const p = { ...demoTerms(item), checkout_mode: 'gateway', payment_mode: 'store_checkout', currency: item.currency,
    merchant_id: item.merchant_id, total_cents: item.price_cents, items: [{ sku: item.product_id, quantity: 1,
      variant: item.variant_id, unit_price_cents: item.price_cents }], evidence: { purchase_evidence: { [item.product_id]: item } } };
  assert.equal(enrolled(p), true);
  for (const change of [{ shipping_cents: undefined }, { tax_cents: 1 }, { merchant_id: 'external' },
    { payable_total_cents: 1 }, { checkout_mode: 'handoff' }]) assert.ok(!enrolled({ ...p, ...change }));
  assert.deepEqual(demoTerms({ ...item, source: 'shopify' }), {});
});

test('webhook requires all transmission headers and retries verifier outages', async () => {
  const headers = { 'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1',
    'paypal-auth-algo': 'SHA256withRSA', 'paypal-transmission-id': 'fixture',
    'paypal-transmission-sig': 'fixture', 'paypal-transmission-time': new Date().toISOString() };
  const body = { id: 'event', event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: 'order' } };
  let calls = 0;
  const handler = webhook({ env, paypal: { verifyWebhook() { calls++; throw Error('offline'); } } });
  const invoke = missing => handler({ body, get: name => name === missing ? undefined : headers[name] }, { sendStatus: n => n });
  for (const key of Object.keys(headers)) assert.equal(await invoke(key), 400);
  assert.equal(calls, 0);
  assert.equal(await invoke(), 503);
  assert.equal(calls, 1);
});

test('007A exact USD item total and every signed zero adjustment are required', () => {
  const money = value => ({ value, currency_code: 'USD' });
  const p = { currency: 'USD', shipping_cents: 0, tax_cents: 0, payable_charges_known: true,
    payable_total_cents: 1499, total_cents: 1499, items: [{ sku: 'mouse', quantity: 1, unit_price_cents: 1499 }] };
  const line = { sku: 'mouse', quantity: '1', unit_amount: money('14.99') };
  const unit = { amount: { ...money('14.99'), breakdown: { item_total: money('14.99') } }, items: [line] };
  const check = (fields, item = line) => matchesFinancialTerms({
    amount: { ...unit.amount, breakdown: { ...unit.amount.breakdown, ...fields } }, items: [item] }, p);
  assert.equal(check({}), true);
  for (const field of ['shipping','tax_total','handling','insurance','shipping_discount','discount']) {
    assert.equal(check({ [field]: money('0.00') }), true);
    for (const bad of [null, money('0.01'), money('0.001'), money('-0.00'), { value: '0.00', currency_code: 'EUR' }])
      assert.equal(check({ [field]: bad }), false, field);
  }
  assert.equal(check({ item_total: undefined }), false);
  assert.equal(check({ item_total: money('14.98'), shipping: money('0.01') }), false);
  assert.equal(check({}, { ...line, tax: money('0.01') }), false);
  assert.equal(check({}, { ...line, quantity: '2' }), false);
  assert.equal(matchesFinancialTerms(unit, { ...p, shipping_cents: undefined }), false);
  assert.equal(matchesFinancialTerms(unit, { ...p, tax_cents: null }), false);
  assert.equal(matchesFinancialTerms(unit, { ...p, payable_total_cents: 1500 }), false);
});
