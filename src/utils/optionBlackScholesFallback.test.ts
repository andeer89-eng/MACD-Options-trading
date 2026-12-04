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

test('estimateBlackScholesOptionGreeks matches real DoltHub SPY 2026-11-20 put skew and ATM calls within 0.03', () => {
  // Exact rows from dolthub_spy_chain_2026-11-20_489d7918.csv (SPX 6910.39 -> SPY ~691.04 at 2026-11-20 close)
  const nowMs = Date.parse('2026-11-20T21:00:00.000Z');
  const spotPrice = 691.04;
  const surfaceSamples = [
    { symbol: 'SPY261218P00585000', bid: 3.78, ask: 3.96, doltIv: 0.477, doltDelta: -0.0871 },
    { symbol: 'SPY261218P00650000', bid: 10.67, ask: 10.96, doltIv: 0.368, doltDelta: -0.2469 },
    { symbol: 'SPY261218P00695000', bid: 23.41, ask: 23.77, doltIv: 0.298, doltDelta: -0.5019 },
  ];

  for (const row of surfaceSamples) {
    const est = estimateBlackScholesOptionGreeks({
      symbol: row.symbol,
      spotPrice,
      bidPrice: row.bid,
      askPrice: row.ask,
      nowMs,
    });
    assert.ok(est, `Failed BS estimate for ${row.symbol}`);
    assert.ok(
      Math.abs(est.delta - row.doltDelta) <= 0.03,
      `${row.symbol} delta ${est.delta} drifted from DoltHub ${row.doltDelta}`,
    );
    assert.ok(
      Math.abs(est.impliedVolatility - row.doltIv) <= 0.03,
      `${row.symbol} IV ${est.impliedVolatility} drifted from DoltHub ${row.doltIv}`,
    );
  }
});

