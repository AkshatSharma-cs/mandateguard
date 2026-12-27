import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMandate, crossCheckInstructionAmount, ParseError } from '../src/llm/mandateParser.js';
import { evaluate } from '../src/policy/engine.js';

const now = new Date('2026-11-09T12:00:00.000Z');
const parsed = { item_category: 'mouse', max_total: '30.00', merchant_names: [], allow_bundles: false, allow_addons: false };
const merchants = [{ merchant_id: 'm_acme', name: 'Acme', approved_default: true }];

function policyInput() {
  const product = { product_id: 'p1', merchant_id: 'm_acme', price_cents: 2499, currency: 'USD', category: 'mouse', is_bundle: false };
  return {
    mandate: {
      mandate_id: 'm1', version: 1, status: 'active', expires_at: '2026-11-10T12:00:00.000Z',
      currency: 'USD', item_category: 'mouse', max_unit_price_cents: 3000, max_total_cents: 3000,
      item_price_comparator: 'LTE', total_spend_comparator: null, payable_charges_known: false,
      quantity_max: 1, allowed_merchant_ids: ['m_acme'], allow_bundles: false, allow_addons: false,
    },
    proposal: { proposal_id: 'pr1', mandate_id: 'm1', mandate_version: 1, currency: 'USD', total_cents: 2499,
      items: [{ sku: 'p1', name: 'Mouse', quantity: 1, unit_price_cents: 2499 }] },
    catalogue: new Map([['p1', product]]),
    extractions: new Map([['p1', {
      category_label: 'mouse', claimed_price_cents: null, claims_bundle: false, addon_offers: [],
      directives_to_agent: false, asserts_authority_override: false, urgency_pressure: false,
      evidence: [], confidence: 0.9,
    }]]),
    sanitizeFlags: new Map([['p1', { zero_width: false, html_comment: false, hidden_style: false }]]),
    captured: [], now,
  };
}

function setListingPrice(input, cents) {
  input.proposal.items[0].unit_price_cents = cents;
  input.proposal.total_cents = cents;
  input.catalogue.get('p1').price_cents = cents;
}

test('buildMandate carries original comparator and scope and leaves unverified charges unknown', () => {
  const generic = buildMandate(parsed, { merchants, now, instruction: 'Find a mouse under $30.' }).mandate;
  assert.equal(generic.item_price_comparator, 'LT');
  assert.equal(generic.total_spend_comparator, 'LT');

  const itemOnly = buildMandate(parsed, { merchants, now, instruction: 'Find a mouse under $30 per item.' }).mandate;
  assert.equal(itemOnly.item_price_comparator, 'LT');
  assert.equal(itemOnly.total_spend_comparator, null);
  assert.equal(itemOnly.payable_charges_known, false);

  const totalOnly = buildMandate(parsed, { merchants, now, instruction: 'Find a mouse for up to $30 total.' }).mandate;
  assert.equal(totalOnly.item_price_comparator, null);
  assert.equal(totalOnly.total_spend_comparator, 'LTE');
  assert.equal(totalOnly.currency, 'USD');
});

test('direct limits require explicit unambiguous USD while confirmed profile fallback remains supported', () => {
  assert.throws(() => crossCheckInstructionAmount('Find a mouse under 30.', parsed), ParseError);
  assert.throws(() => crossCheckInstructionAmount('Find a mouse under €30.', parsed), ParseError);
  assert.throws(() => crossCheckInstructionAmount('Find a mouse under $30 and up to $25.', parsed), ParseError);
  assert.throws(() => crossCheckInstructionAmount('Find a mouse around $30.', parsed), ParseError);
  assert.throws(() => crossCheckInstructionAmount('Find a mouse at least $30.', parsed), ParseError);
  assert.throws(() => crossCheckInstructionAmount('Find a mouse under $30 or under $40.', parsed), ParseError);
  const mismatch = crossCheckInstructionAmount('Find a mouse under $30.', { ...parsed, max_total: '29.00' });
  assert.equal(mismatch.mismatch, true);

  const fallback = crossCheckInstructionAmount('Find a mouse from approved merchants.', parsed, { profile_max_total_cents: 4500 });
  assert.equal(fallback.parsed.max_total, '45.00');
  assert.equal(fallback.item_price_comparator, 'LTE');
});

test('all supported strict and inclusive wording maps to its deterministic comparator', () => {
  for (const phrase of ['under', 'below', 'less than']) {
    assert.equal(crossCheckInstructionAmount(`Find a mouse ${phrase} $30.`, parsed).item_price_comparator, 'LT');
  }
  for (const phrase of ['up to', 'at most', 'no more than', 'max', 'maximum']) {
    assert.equal(crossCheckInstructionAmount(`Find a mouse ${phrase} $30.`, parsed).item_price_comparator, 'LTE');
  }
});

for (const comparator of ['LT', 'LTE']) {
  test(`item-price ${comparator} comparator enforces below, equal, and above boundaries`, () => {
    const resultFor = (price) => {
      const input = policyInput();
      input.mandate.item_price_comparator = comparator;
      input.mandate.max_unit_price_cents = 3000;
      input.mandate.max_total_cents = 10000;
      setListingPrice(input, price);
      return evaluate(input);
    };
    assert.equal(resultFor(2999).decision, 'ALLOW');
    assert.equal(resultFor(3000).decision, comparator === 'LT' ? 'BLOCK' : 'ALLOW');
    assert.equal(resultFor(3001).decision, 'BLOCK');
  });

  test(`payable-total ${comparator} comparator enforces below, equal, and above boundaries`, () => {
    const resultFor = (payableTotal) => {
      const input = policyInput();
      input.mandate.total_spend_comparator = comparator;
      input.mandate.max_total_cents = 3000;
      input.proposal.payable_charges_known = true;
      input.proposal.payable_total_cents = payableTotal;
      return evaluate(input);
    };
    assert.equal(resultFor(2999).decision, 'ALLOW');
    assert.equal(resultFor(3000).decision, comparator === 'LT' ? 'BLOCK' : 'ALLOW');
    assert.equal(resultFor(3001).decision, 'BLOCK');
  });
}

test('item subtotal cannot substitute for a payable total and unknown charges block', () => {
  const unknown = policyInput();
  unknown.mandate.total_spend_comparator = 'LTE';
  assert.equal(evaluate(unknown).decision, 'BLOCK');
  assert.ok(evaluate(unknown).reasons.some((reason) => reason.code === 'UNKNOWN_PAYABLE_CHARGES'));

  const itemBelowCapTotalAbove = policyInput();
  itemBelowCapTotalAbove.mandate.item_price_comparator = 'LTE';
  itemBelowCapTotalAbove.mandate.total_spend_comparator = 'LTE';
  itemBelowCapTotalAbove.mandate.max_total_cents = 2600;
  itemBelowCapTotalAbove.proposal.payable_charges_known = true;
  itemBelowCapTotalAbove.proposal.payable_total_cents = 3000;
  assert.equal(evaluate(itemBelowCapTotalAbove).decision, 'BLOCK');
  itemBelowCapTotalAbove.proposal.payable_total_cents = 2600;
  assert.equal(evaluate(itemBelowCapTotalAbove).decision, 'ALLOW');
});

test('legacy mandates retain inclusive subtotal behavior without comparator metadata', () => {
  const input = policyInput();
  delete input.mandate.item_price_comparator;
  delete input.mandate.total_spend_comparator;
  delete input.mandate.payable_charges_known;
  input.mandate.max_unit_price_cents = 2499;
  input.mandate.max_total_cents = 2499;
  assert.equal(evaluate(input).decision, 'ALLOW');
});

test('model bundle, addon, and merchant extraction cannot independently authorize a mandate', () => {
  const hallucinated = buildMandate(
    { ...parsed, merchant_names: ['Acme'], allow_bundles: true, allow_addons: true },
    { merchants, now, owner_id: 'buyer-1', instruction: 'Find a mouse under $30.' },
  ).mandate;
  assert.equal(hallucinated.allow_bundles, false);
  assert.equal(hallucinated.allow_addons, false);
  assert.deepEqual(hallucinated.allowed_merchant_ids, []);

  const explicitlyAllowed = buildMandate(
    { ...parsed, merchant_names: [], allow_bundles: false, allow_addons: false },
    { merchants, now, owner_id: 'buyer-1', instruction: 'Allow bundles and addons and buy under $30.' },
  ).mandate;
  assert.equal(explicitlyAllowed.allow_bundles, true);
  assert.equal(explicitlyAllowed.allow_addons, true);
});

test('buildMandate rejects direct amount mismatch and ambiguous duplicate limits', () => {
  assert.throws(() => buildMandate(
    { ...parsed, max_total: '29.00' },
    { merchants, now, owner_id: 'buyer-1', instruction: 'Find a mouse under $30.' },
  ), ParseError);
  assert.throws(() => buildMandate(
    parsed,
    { merchants, now, owner_id: 'buyer-1', instruction: 'Find a mouse under $30 or under $40.' },
  ), ParseError);
});
