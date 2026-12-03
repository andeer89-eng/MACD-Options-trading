import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarketDataService } from './marketData.ts';
import type { CboeDelayedIndexQuote, CboeIndexSymbol } from './cboeDelayedData.ts';

function quote(symbol: CboeIndexSymbol, price: number): CboeDelayedIndexQuote {
  return {
    symbol,
    price,
    changeNominal: 0.25,
    changePct: 1.2,
    dayHigh: price + 0.5,
    dayLow: price - 0.5,
    previousClose: price - 0.25,
    sourceTimestamp: '2026-12-03T15:00:00.000Z',
    retrievedAt: '2026-12-03T15:01:00.000Z',
    latencyClass: 'CBOE_PUBLIC_DELAYED',
    executionEligible: false,
  };
}

test('CBOE overview consumes CBOE index values and reports delayed-only provenance', async () => {
  const requested: CboeIndexSymbol[] = [];
  const marketData = createMarketDataService({
    fetchCboeIndexQuoteOverride: async (symbol) => {
      requested.push(symbol);
      return symbol === 'VIX' ? quote(symbol, 18.4)
        : symbol === 'VIX9D' ? quote(symbol, 15.2)
        : symbol === 'VIX3M' ? quote(symbol, 21.1)
        : quote(symbol, 126.4);
    },
    fetchCboeRawChainOverride: async () => null,
  });

  const overview = await marketData.fetchLiveCboeData(true);
  assert.deepEqual(requested.sort(), ['SKEW', 'VIX', 'VIX3M', 'VIX9D']);
  assert.equal(overview.vixIndex, 18.4);
  assert.equal(overview.vix9dIndex, 15.2);
  assert.equal(overview.vix3mIndex, 21.1);
  assert.equal(overview.cboeSkewIndex, 126.4);
  assert.equal(overview.quoteLatencyClass, 'CBOE_PUBLIC_DELAYED');
  assert.equal(overview.executionEligible, false);
  assert.equal(overview.sourceTimestamps?.VIX, '2026-12-03T15:00:00.000Z');
  assert.equal(overview.marketMakerGammaRegime, 'UNAVAILABLE');
  assert.equal(overview.gexMethodology, 'UNAVAILABLE');
  assert.match(overview.dataSource, /CBOE Public Delayed Index Quotes/);
});

test('CBOE overview does not synthesize values from an unavailable upstream feed', async () => {
  const marketData = createMarketDataService({
    fetchCboeIndexQuoteOverride: async () => null,
    fetchCboeRawChainOverride: async () => null,
  });
  const overview = await marketData.fetchLiveCboeData(true);
  assert.equal(overview.isLive, false);
  assert.equal(overview.vixIndex, null);
  assert.equal(overview.marketMakerGammaRegime, 'UNAVAILABLE');
  assert.equal(overview.executionEligible, false);
});
