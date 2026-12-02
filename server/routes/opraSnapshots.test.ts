import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlpacaIexUnderlyingSpotProvider } from './opraSnapshots.ts';

function alpacaStub(getLatestEquityTrade: (symbol: string) => Promise<any>) {
  return {
    getConfig: () => ({ configured: true, message: 'configured' }),
    getOptionContracts: async () => [],
    getOptionSnapshots: async () => ({
      feed: 'opra' as const,
      fetchedAt: new Date().toISOString(),
      snapshots: [],
    }),
    getLatestEquityTrade,
  };
}

for (const fixedNow of [
  Date.parse('2026-12-02T20:36:00.000Z'),
  Date.parse('2026-03-09T16:00:00.000Z'),
  Date.parse('2026-11-02T17:00:00.000Z'),
]) {
  test(`OPRA underlying spot uses a fresh authenticated Alpaca IEX trade at ${new Date(fixedNow).toISOString()}`, async () => {
    let requestedSymbol = '';
    const provider = createAlpacaIexUnderlyingSpotProvider(alpacaStub(async (symbol) => {
      requestedSymbol = symbol;
      return {
        symbol,
        price: 202.35,
        timestamp: new Date(fixedNow - 30_000).toISOString(),
        feed: 'iex' as const,
      };
    }), () => fixedNow);

    const result = await provider('AAPL');
    assert.equal(requestedSymbol, 'AAPL');
    assert.equal(result.symbol, 'AAPL');
    assert.equal(result.price, 202.35);
    assert.equal(result.source, 'ALPACA_IEX_LATEST_TRADE');
    assert.equal(result.timestamp, new Date(fixedNow - 30_000).toISOString());
  });
}

test('OPRA underlying spot fails closed on stale, malformed or non-IEX trades', async () => {
  const fixedNow = Date.parse('2026-12-02T20:36:00.000Z');
  for (const trade of [
    { symbol: 'AAPL', price: 200, timestamp: new Date(fixedNow - 120_000).toISOString(), feed: 'iex' },
    { symbol: 'AAPL', price: 0, timestamp: new Date(fixedNow - 1_000).toISOString(), feed: 'iex' },
    { symbol: 'AAPL', price: 200, timestamp: new Date(fixedNow - 1_000).toISOString(), feed: 'sip' },
  ]) {
    const provider = createAlpacaIexUnderlyingSpotProvider(
      alpacaStub(async () => trade),
      () => fixedNow,
    );
    await assert.rejects(provider('AAPL'), /missing, invalid or stale/);
  }
});
