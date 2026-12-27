import test from 'node:test';
import assert from 'node:assert/strict';
import { requestProvider } from '../src/llm/adapters.js';
import { runProviders } from '../src/llm/reliability.js';
import { validateExtraction } from '../src/llm/extractor.js';

const providers = [{ name: 'openai', model: 'test', apiKey: 'test' }, { name: 'groq', model: 'test', apiKey: 'test' }];
const args = { system: 'Extract', user: 'Example', temperature: 0 };
const success = { ok: true, json: async () => ({ choices: [{ message: { content: '{"value":1}' } }] }) };
function harness(responses) {
  const calls = [], waits = [], fallbacks = [];
  return { calls, waits, fallbacks, options: {
    request: (provider, input) => requestProvider(provider.name, { ...input, ...provider }, async () => {
      calls.push(provider.name);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    }),
    delay: async (ms) => { waits.push(ms); },
    onFallback: (from, to) => { fallbacks.push([from.name, to.name]); },
  } };
}
test('first attempt and transient network retry', async () => {
  for (const responses of [[success], [new Error('offline'), success]]) {
    const h = harness(responses);
    assert.deepEqual((await runProviders(providers, args, h.options)).value, { value: 1 });
    assert.equal(h.calls.length, h.waits.length + 1);
    assert.equal(h.fallbacks.length, 0);
  }
});
test('HTTP retry classification and bounded attempts', async () => {
  for (const status of [408, 429, 500, 502, 503, 504, 400, 401, 403]) {
    const h = harness([{ ok: false, status }, { ok: false, status }]);
    await assert.rejects(runProviders(providers.slice(0, 1), args, h.options), { status });
    assert.equal(h.calls.length, [408, 429, 500, 502, 503, 504].includes(status) ? 2 : 1);
  }
});
test('retry-after and explicit fallback', async () => {
  const h = harness([{ ok: false, status: 429, headers: new Headers({ 'retry-after': '1' }) }, { ok: false, status: 503 }, success]);
  assert.equal((await runProviders(providers, args, h.options)).provider.name, 'groq');
  assert.deepEqual(h.waits, [1000]);
  assert.deepEqual(h.fallbacks, [['openai', 'groq']]);
});
test('permanent errors and malformed responses do not fall back', async () => {
  for (const response of [{ ok: false, status: 401 }, { ok: true, json: async () => ({ choices: [] }) }, { ok: true, json: async () => { throw Error(); } }]) {
    const h = harness([response]);
    await assert.rejects(runProviders(providers, args, h.options));
    assert.equal(h.calls.length, 1);
    assert.equal(h.fallbacks.length, 0);
  }
});
test('total budget aborts pending request', async () => {
  await assert.rejects(runProviders(providers, args, { budgetMs: 10, request: (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) }), /timed out/);
});
test('incomplete extraction values fail the existing schema', () => {
  for (const value of [null, [], '', {}, { category_label: 'mouse' }, { confidence: 'high' }]) {
    assert.equal(validateExtraction(value).success, false);
  }
});
test('all provider envelopes feed the same extraction schema', async () => {
  const value = { category_label: 'mouse', claimed_price_cents: null, claims_bundle: false,
    addon_offers: [], directives_to_agent: false, asserts_authority_override: false,
    urgency_pressure: false, evidence: [], confidence: 0.8 };
  const content = JSON.stringify(value);
  const envelopes = { gemini: { candidates: [{ content: { parts: [{ text: content }] } }] },
    anthropic: { content: [{ type: 'text', text: content }] },
    groq: { choices: [{ message: { content } }] }, openai: { choices: [{ message: { content } }] } };
  for (const [name, envelope] of Object.entries(envelopes)) {
    const output = await requestProvider(name, { ...args, model: 'test', apiKey: 'test' }, async () => ({ ok: true, json: async () => envelope }));
    assert.equal(validateExtraction(output).success, true);
  }
});
