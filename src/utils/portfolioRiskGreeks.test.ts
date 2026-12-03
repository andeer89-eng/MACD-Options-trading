import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyOpraGreeksToRiskPositions } from './portfolioRiskGreeks.ts';

const optionPosition = {
  symbol: 'AAPL261218C00200000',
  asset_class: 'us_option',
  qty: 1,
  side: 'long' as const,
  market_value: 300,
};
const equityPosition = {
  symbol: 'AAPL',
  asset_class: 'us_equity',
  qty: 100,
  side: 'long' as const,
  market_value: 20_000,
};

describe('portfolioRiskGreeks', () => {
  it('copies fresh OPRA Vega/Theta and the observation time onto option positions', () => {
    const [option, equity] = applyOpraGreeksToRiskPositions([optionPosition, equityPosition], [
      {
        symbol: 'aapl261218c00200000',
        feed: 'opra',
        quoteStatus: 'FRESH',
        quoteTimestamp: '2026-12-03T14:00:00.000Z',
        theta: -0.04,
        vega: 0.12,
      },
    ]);

    assert.equal(option.vega, 0.12);
    assert.equal(option.theta, -0.04);
    assert.equal(option.deltaTimestampMs, Date.parse('2026-12-03T14:00:00.000Z'));
    assert.equal(option.market_value, 300);
    assert.equal(equity.vega, undefined);
    assert.equal(equity.theta, undefined);
  });

  it('ignores indicative, stale and greek-less quotes instead of pricing them', () => {
    const [indicative, stale, missingGreeks, noQuote] = applyOpraGreeksToRiskPositions(
      [optionPosition, optionPosition, optionPosition, equityPosition],
      [
        { symbol: optionPosition.symbol, feed: 'indicative', quoteStatus: 'FRESH', theta: -1, vega: 1 },
        { symbol: optionPosition.symbol, feed: 'opra', quoteStatus: 'STALE', theta: -1, vega: 1 },
        { symbol: optionPosition.symbol, feed: 'opra', quoteStatus: 'FRESH', theta: null, vega: null },
      ],
    );

    assert.equal(indicative.vega, undefined);
    assert.equal(stale.vega, undefined);
    assert.equal(missingGreeks.vega, undefined);
    assert.equal(noQuote.vega, undefined);
  });
});
