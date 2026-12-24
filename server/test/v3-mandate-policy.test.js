import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTaskInstruction, buildUnprofiledTask } from '../src/mandates/v3.js';

test('under, below, and less than create strict maximums and preserve required product specifications', async () => {
  for (const phrase of ['under $50', 'below $50', 'less than $50']) {
    const parsed = await parseTaskInstruction(`Find a wireless keyboard ${phrase}. Only approved merchants. No bundles.`);
    assert.equal(parsed.max_total, '50.00');
    assert.equal(parsed.max_total_comparison, 'lt');
    assert.deepEqual(parsed.category_terms, ['keyboard']);
    assert.equal(parsed.allow_bundles, false);
    assert.equal(parsed.allowed_domains, null);
    const mandate = buildUnprofiledTask(parsed, { instruction: 'Find a wireless keyboard under $50.' });
    assert.equal(mandate.max_total_comparison, 'lt');
    assert.deepEqual(mandate.allowed_merchant_ids, ['m_acme', 'm_byte', 'm_zen']);
    assert.deepEqual(mandate.required_specifications, ['wireless']);
  }
});

test('a task without an approved-merchant instruction keeps an empty allowlist', async () => {
  const parsed = await parseTaskInstruction('Find a wireless keyboard under $50. No bundles.');
  const mandate = buildUnprofiledTask(parsed, { instruction: 'Find a wireless keyboard under $50. No bundles.' });
  assert.deepEqual(mandate.allowed_merchant_ids, []);
});
