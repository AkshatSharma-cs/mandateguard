import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adjustedRating, rankOffers } from '../src/catalogue/ranking.js';
import { discoveryConstraints } from '../src/catalogue/intent.js';

const stars = (value, count) => ({ value, count, scale_max: 5 });
const offer = (id, changes = {}) => ({
  product_id: id, variant_id: id, offer_id: id, outcome: 'MATCH', price_cents: 1000,
  rating: null, shipping_estimates: [], ...changes,
});
const rank = (items, query = 'Mouse') => rankOffers(items, discoveryConstraints({ query }));
const a = offer('a');
const b = offer('b');
const popular = offer('popular', { price_cents: 1100, rating: stars(4.8, 1000) });
const perfect = offer('perfect', { rating: stars(5, 1) });

test('Bayesian rating shrinks sparse five-star evidence and supports custom priors', () => {
  assert.equal(adjustedRating(stars(5, 100)), 0.875);
  assert.equal(adjustedRating(stars(5, 100), { prior: 3 }), 0.75);
  assert.ok(adjustedRating(popular.rating) > adjustedRating(perfect.rating));
  assert.equal(adjustedRating(stars(5, null)), null);
});

for (const [query, winner] of [
  ['Mouse under $20', 'popular'], ['Cheapest mouse under $20', 'perfect'],
  ['Highest rated mouse', 'perfect'], ['Best value mouse under $20', 'popular'],
  ['Best-selling mouse', 'popular'],
]) test('D6 ' + query, () => {
  const result = rank([perfect, popular], query);
  assert.equal(result.recommended_offer_id, winner);
  assert.deepEqual(rank([popular, perfect], query), result);
  assert.equal(result.matches[1].ranking.summary, null);
});

test('identical scores use offer identity and ignore provider order', () => {
  assert.deepEqual(rank([a, b]), rank([b, a]));
  assert.equal(rank([b, a]).recommended_offer_id, 'a');
  assert.equal(rank([b, a]).matches[0].ranking.score, 1);
});

test('lower comparable price wins without a budget', () => {
  assert.equal(rank([a, offer('z', { price_cents: 900 })]).recommended_offer_id, 'z');
});

test('unsupported sales and rating requests avoid unsupported superlatives', () => {
  for (const query of ['Best-selling mouse', 'Highest rated mouse']) {
    const result = rank([a, b], query);
    assert.equal(result.mode, 'best_match');
    assert.equal(result.matches[0].ranking.summary, 'Best match among these results');
  }
});

test('delivery compares the same shipping option and ignores expired timing', () => {
  const result = rank([offer('a', { retrieved_at: '2026-01-01T00:00:00Z', shipping_estimates: [
    { price_cents: 0, latest: '2025-12-31T00:00:00Z' }, { price_cents: 500, latest: '2026-01-02T00:00:00Z' },
  ] })]);
  const { components, tradeoffs } = result.matches[0].ranking;
  assert.equal(components.delivery, 0.6875);
  assert.ok(tradeoffs.includes('Estimated shipping adds $5.00.'));
});

test('missing ratings and shipping get zero weight contribution with a shared denominator', () => {
  const rated = offer('z', { rating: stars(4, 100), shipping_estimates: [{ price_cents: 0 }] });
  const result = rank([a, rated]);
  const second = result.matches[1].ranking;
  assert.equal(second.score, 25 / 85);
  assert.equal(second.components.delivery, null);
  assert.equal(result.matches[0].ranking.components.delivery, 0.5);
  assert.ok(second.tradeoffs.includes('Shipping cost is unknown.'));
});

test('duplicate IDs collapse and alternate variants remain accessible after distinct products', () => {
  const alternate = offer('b', { product_id: 'a' });
  assert.deepEqual(rank([a, alternate, a, offer('c')]).matches.map(item => item.offer_id), ['a', 'c', 'b']);
});

test('only qualifying offers can have a recommendation', () => {
  const blocked = [offer('x', { outcome: 'REJECT' }), offer('y', { outcome: 'NEEDS_EVIDENCE' })];
  assert.equal(rank(blocked).recommended_offer_id, null);
  const result = rank([...blocked, a]);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].ranking.summary, 'Only confirmed match');
  assert.deepEqual(result.matches[0].ranking.reasons, ['Item price $10.00.']);
});

const quoted = (id, item, cents, overrides = {}) => offer(id, {
  price_cents: item, currency: 'USD',
  shipping_estimates: [{ title: 'Standard', currency: 'USD', price_cents: cents, ...overrides }],
});
const inMarket = (items, query = 'Mouse under $30') => rankOffers(items,
  discoveryConstraints({ query, market: { country: 'US', currency: 'USD' } }));
const cheap = quoted('cheap', 999, 1500);
const free = quoted('free', 1899, 0);

for (const query of ['Mouse under $30', 'Best value mouse under $30']) test('D6.1 estimated affordability for ' + query, () => {
  const result = inMarket([cheap, free], query);
  assert.equal(result.recommended_offer_id, 'free');
  assert.deepEqual(result.matches.map(row => row.ranking.components.affordability), [1, 0]);
  assert.ok(result.matches.every(row => row.ranking.components.delivery === null));
  assert.ok(result.matches[1].ranking.tradeoffs.includes('$9.99 item price + $15.00 estimated shipping = $24.99 before applicable taxes.'));
  assert.deepEqual(inMarket([free, cheap], query), result);
});

for (const [label, other] of [
  ['unknown', quoted('other', 1899, null)], ['incompatible method', quoted('other', 1899, 0, { title: 'Express' })],
  ['incompatible currency', quoted('other', 1899, 0, { currency: 'CAD' })],
  ['threshold not cleared', quoted('other', 1899, 0, { free_over_cents: 1899 })],
]) test('D6.1 item-price fallback for ' + label, () => {
  const result = inMarket([cheap, other]);
  assert.equal(result.matches.find(row => row.offer_id === 'cheap').ranking.components.affordability, 1);
  if (label === 'threshold not cleared') assert.ok(result.matches.find(row => row.offer_id === 'other')
    .ranking.tradeoffs.includes('Shipping cost is unknown.'));
});

test('D6.1 equal subtotals with an applicable free threshold tie on affordability', () => {
  const other = quoted('other', 2499, 0, { free_over_cents: 2000 });
  const result = inMarket([other, cheap]);
  assert.deepEqual(result.matches.map(row => row.ranking.components.affordability), [1, 1]);
  assert.deepEqual(result, inMarket([cheap, other]));
});

test('D6.1 preserves cheapest-item precedence and handles universally missing quotes', () => {
  assert.equal(inMarket([cheap, free], 'Cheapest mouse under $30').recommended_offer_id, 'cheap');
  const result = inMarket([a, offer('z', { price_cents: 2000 })]);
  assert.equal(result.recommended_offer_id, 'a');
  assert.ok(result.matches.every(row => row.ranking.components.delivery === null));
});

test('D6.1 evidence for quality and popularity can outweigh a higher subtotal', () => {
  const wellRated = { ...cheap, rating: stars(4.9, 500) };
  assert.equal(inMarket([wellRated, free]).recommended_offer_id, 'cheap');
});
