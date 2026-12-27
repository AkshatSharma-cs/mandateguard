import test from 'node:test';
import assert from 'node:assert/strict';
import { requestProvider, parseObject } from '../src/llm/adapters.js';

const args = { system: 'Extract JSON', user: 'Example', temperature: 0, model: 'test-model', apiKey: 'test-key' };
const responses = {
  gemini: { candidates: [{ content: { parts: [{ text: '{"value":1}' }] } }] },
  anthropic: { content: [{ type: 'text', text: '{"value":1}' }] },
  groq: { choices: [{ message: { content: '{"value":1}' } }] },
  openai: { choices: [{ message: { content: '{"value":1}' } }] },
};
for (const name of Object.keys(responses)) {
  test(`${name} adapter sends its request format and reads JSON`, async () => {
    let request;
    const result = await requestProvider(name, args, async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => responses[name] };
    });
    assert.deepEqual(result, { value: 1 });
    const payload = JSON.parse(request.options.body);
    if (name === 'gemini') {
      assert.match(request.url, /generateContent$/);
      assert.equal(payload.generationConfig.responseMimeType, 'application/json');
    } else if (name === 'anthropic') {
      assert.equal(request.options.headers['anthropic-version'], '2023-06-01');
      assert.equal(payload.model, args.model);
    } else {
      assert.equal(payload.response_format.type, 'json_object');
      assert.equal(payload.messages[1].content, args.user);
    }
  });
}
test('invalid configuration does not make a request', async () => {
  const noRequest = () => { throw new Error('unexpected request'); };
  await assert.rejects(requestProvider('unknown', args, noRequest), { code: 'PROVIDER_CONFIG' });
  await assert.rejects(requestProvider('groq', { ...args, apiKey: '' }, noRequest), { code: 'PROVIDER_CONFIG' });
});
test('HTTP failures distinguish transient and permanent errors', async () => {
  for (const [status, retryable] of [[429, true], [503, true], [401, false]]) {
    await assert.rejects(requestProvider('openai', args, async () => ({ ok: false, status })), { status, retryable });
  }
});
test('malformed provider data is rejected', async () => {
  assert.throws(() => parseObject('not JSON'));
  assert.throws(() => parseObject('[]'));
  await assert.rejects(requestProvider('gemini', args, async () => ({ ok: true, json: async () => null })));
});
test('network failures are classified and cancellation is preserved', async () => {
  await assert.rejects(requestProvider('groq', args, async () => { throw new Error('offline'); }), { retryable: true });
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(requestProvider('groq', { ...args, signal: controller.signal }, async () => { throw new Error('aborted'); }), /cancelled/);
});
