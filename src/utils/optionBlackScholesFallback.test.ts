import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateBlackScholesOptionGreeks, parseOccOptionFull } from './optionBlackScholesFallback.ts';

test('parseOccOptionFull extracts underlying, expiration, type and strike', () => {
  const parsed = parseOccOptionFull('SPY261218P00560000');
  assert.deepEqual(parsed, {
    underlying: 'SPY',
    expirationDate: '2026-12-18',
    optionType: 'PUT',
    strike: 560,
  });
  assert.equal(parseOccOptionFull('INVALID'), null);
});

test('estimateBlackScholesOptionGreeks derives OTM put delta and IV from mid price when Greeks omitted', () => {
  const nowMs = Date.parse('2026-12-02T15:00:00.000Z');
  const est = estimateBlackScholesOptionGreeks({
    symbol: 'SPY261218P00560000',
    spotPrice: 590,
    bidPrice: 1.45,
    askPrice: 1.55,
    impliedVolatility: null,
    nowMs,
  });
  assert.ok(est);
  assert.ok(est.delta < 0 && est.delta > -0.35, `Expected OTM put delta between -0.35 and 0, got ${est.delta}`);
  assert.ok(est.gamma > 0);
  assert.ok(est.theta < 0);
  assert.ok(est.impliedVolatility >= 0.05 && est.impliedVolatility <= 1.0);
});

test('estimateBlackScholesOptionGreeks derives positive call delta for near-ATM calls', () => {
  const nowMs = Date.parse('2026-12-02T15:00:00.000Z');
  const est = estimateBlackScholesOptionGreeks({
    symbol: 'AAPL261218C00230000',
    spotPrice: 230,
    bidPrice: 4.9,
    askPrice: 5.1,
    impliedVolatility: null,
    nowMs,
  });
  assert.ok(est);
  assert.ok(est.delta > 0.45 && est.delta < 0.65, `Expected ATM call delta near ~0.52, got ${est.delta}`);
});
