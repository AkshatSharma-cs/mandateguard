import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTaskInstruction, buildUnprofiledTask } from '../src/mandates/v3.js';
import { evaluate } from '../src/policy/engine.js';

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

test('Shop prefill instruction retains strict and inclusive budget boundaries through mandate persistence and protected policy', async () => {
  for (const [wording, comparator] of [['under', 'lt'], ['up to', 'lte']]) {
    const instruction = `mouse: Wireless mouse. ${wording} $20.00 per item`;
    const parsed = await parseTaskInstruction(instruction);
    const saved = buildUnprofiledTask(parsed, { instruction });
    assert.equal(saved.max_total_comparison, comparator);
    assert.equal(saved.original_instruction, instruction);
    for (const [cents, expected] of [[1999, 'ALLOW'], [2000, comparator === 'lt' ? 'BLOCK' : 'ALLOW'], [2001, 'BLOCK']]) {
      const mandate = { ...saved, mandate_id: 'budget-test', status: 'active', expires_at: '2099-01-01T00:00:00.000Z' };
      const listing = { product_id: 'p', merchant_id: 'demo:store', price_cents: cents, payable_total_cents: cents,
        currency: 'USD', category: 'mouse', is_bundle: false };
      const result = evaluate({
        mandate, proposal: { proposal_id: 'proposal', mandate_id: mandate.mandate_id, mandate_version: mandate.version,
          currency: 'USD', total_cents: cents, items: [{ sku: 'p', name: 'Wireless mouse', quantity: 1, unit_price_cents: cents }] },
        catalogue: new Map([['p', listing]]), extractions: new Map([['p', { category_label: 'mouse', evidence: [], confidence: 1 }]]),
        sanitizeFlags: new Map([['p', { zero_width: false, html_comment: false, hidden_style: false }]]), captured: [],
        now: new Date('2026-11-09T12:00:00.000Z'),
      });
      assert.equal(result.reasons.some(reason => reason.code === 'OVER_BUDGET'), expected === 'BLOCK',
        `${wording} $20.00 at ${cents} cents: ${JSON.stringify(result.reasons)}`);
    }
  }
});
