import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { app } from '../src/index.js';
import { demoProductUrl } from '../src/catalogue/productUrl.js';

test('curated product URLs use the configured application origin and preserve merchant and product identity', () => {
  const local = demoProductUrl({ merchant_id: 'm_acme', product_id: 'p_a6' }, 'http://localhost:3000');
  assert.equal(local, 'http://localhost:3000/demo-store/acme/p_a6.html');
  const production = demoProductUrl({ merchant_id: 'm_acme', product_id: 'p_a6' }, 'https://shop.example.test/');
  assert.equal(production, 'https://shop.example.test/demo-store/acme/p_a6.html');
  assert.doesNotMatch(production, /localhost|:3000/i);
});

test('demo product pages load by direct navigation and reject invalid tenant or product IDs', async (t) => {
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(`${base}/demo-store/acme/p_a6.html`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Acme StealthClick Wireless Mouse/);
  assert.match(html, /Specifications/);
  assert.match(html, /Merchant/);
  assert.match(html, /Synthetic demo product/);
  assert.match(html, /Return to MandateGuard/);
  const bundle = await fetch(`${base}/demo-store/byte/p_a7.html`);
  assert.equal(bundle.status, 200);
  assert.match(await bundle.text(), /Bundle/);
  assert.equal((await fetch(`${base}/demo-store/byte/p_a6.html`)).status, 404);
  const invalid = await fetch(`${base}/demo-store/acme/missing.html`);
  assert.equal(invalid.status, 404);
  assert.match(await invalid.text(), /Listing not found/);
});
