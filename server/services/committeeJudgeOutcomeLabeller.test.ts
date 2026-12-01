import test from 'node:test';
import assert from 'node:assert/strict';
import { counterfactualPriceBasis } from './committeeJudgeOutcomeLabeller.ts';

const CREATED_AT = Date.parse('2026-01-05T21:00:00.000Z');
const DAY_MS = 86_400_000;

function decisionAt(entryReferencePrice: number) {
  return { createdAt: CREATED_AT, outcomeContext: { entryReferencePrice } } as any;
}

function seriesBeforeAndAfter(before: number[], after: number[]) {
  return [
    ...before.map((close, index) => ({ timestamp: CREATED_AT - (before.length - index) * DAY_MS, close })),
    ...after.map((close, index) => ({ timestamp: CREATED_AT + (index + 1) * DAY_MS, close })),
  ] as any;
}

function basis(before: number[], after: number[]) {
  return counterfactualPriceBasis({ decision: decisionAt(100), candles: seriesBeforeAndAfter(before, after) });
}

test('price-basis guard rejects a 2:1-or-larger split without corroboration', () => {
  for (const after of [50, 40, 33.33, 25, 20, 10]) {
    assert.equal(basis([], [after]), 'MISMATCH', `close ${after} is beyond a plausible session`);
  }
  for (const after of [200, 250]) {
    assert.equal(basis([], [after]), 'MISMATCH', `reverse close ${after} is beyond a plausible session`);
  }
});

test('price-basis guard accepts an ambiguous factor only when the whole series is re-based', () => {
  // 3:2 split: both the bars before and after the decision are on the new basis.
  assert.equal(basis([66.67], [66.67]), 'MISMATCH');
  // A real -33% session leaves the pre-decision bars at the old level.
  assert.equal(basis([100], [66.67]), 'MATCHES');
});

test('price-basis guard catches 5:4 and 4:3 splits but not a normal -20% or -25% session', () => {
  assert.equal(basis([80], [80]), 'MISMATCH');
  assert.equal(basis([100], [80]), 'MATCHES');
  assert.equal(basis([75], [75]), 'MISMATCH');
  assert.equal(basis([100], [75]), 'MATCHES');
});

test('price-basis guard needs corroboration only for factors a session could reach', () => {
  // 0.51 is within 2.5% of 2:1, which is conclusive on its own.
  assert.equal(basis([], [51]), 'MISMATCH');
  assert.equal(basis([], [52]), 'MATCHES');
  // 1.53 is an ambiguous reverse 3:2 ratio, so without a pre-decision bar the
  // decision stays labelable; with a re-based series it is refused.
  assert.equal(basis([], [153]), 'MATCHES');
  assert.equal(basis([153], [153]), 'MISMATCH');
  assert.equal(basis([144], [144]), 'MATCHES');
});

test('price-basis guard stays UNKNOWN without a comparable bar', () => {
  assert.equal(counterfactualPriceBasis({ decision: decisionAt(100), candles: [] }), 'UNKNOWN');
  assert.equal(counterfactualPriceBasis({ decision: { createdAt: CREATED_AT } as any, candles: seriesBeforeAndAfter([], [50]) }), 'UNKNOWN');
  assert.equal(counterfactualPriceBasis({
    decision: decisionAt(100),
    candles: [{ timestamp: CREATED_AT, close: 50 }] as any,
  }), 'UNKNOWN');
  assert.equal(counterfactualPriceBasis({ decision: decisionAt(100), candles: seriesBeforeAndAfter([], [-1]) }), 'UNKNOWN');
});
