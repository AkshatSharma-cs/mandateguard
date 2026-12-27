import test from 'node:test';
import assert from 'node:assert/strict';
import { checkoutBoundary, getDemoStoreDomains } from '../src/payments/checkoutBoundary.js';

test('checkout mode is server-derived and demo-domain configuration overrides the default', () => {
  const observation = { source: 'curated', domain: 'shop.demo.test', url: 'https://shop.demo.test/item' };
  assert.deepEqual(checkoutBoundary({ ...observation, checkout_mode: 'handoff' }, { demoDomains: new Set(['demo.test']) }), { checkout_mode: 'gateway', handoff_url: null });
  assert.deepEqual(checkoutBoundary({ ...observation, source: 'channel3', checkout_mode: 'gateway' }, { demoDomains: new Set(['demo.test']) }), { checkout_mode: 'handoff', handoff_url: observation.url });
  assert.deepEqual([...getDemoStoreDomains('store.test, demo.test')], ['store.test', 'demo.test']);
});
