import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlpacaIexUnderlyingSpotProvider } from './opraSnapshots.ts';

function newYorkDate(timestamp: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(timestamp);
  const value = (type: string) => parts.find(part => part.type === type)?.value || '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function alpacaStub(getHistoricalEquityBars: (input: any) => Promise<any>) {
  return {
    getConfig: () => ({ configured: true, message: 'configured' }),
    getOptionContracts: async () => [],
    getOptionSnapshots: async () => ({
      feed: 'opra' as const,
      fetchedAt: new Date().toISOString(),
      snapshots: [],
    }),
    getHistoricalEquityBars,
  };
}

for (const fixedNow of [
  Date.parse('2026-12-02T20:36:00.000Z'), // EST
  Date.parse('2026-03-09T16:00:00.000Z'), // EDT after spring DST transition
  Date.parse('2026-11-02T17:00:00.000Z'), // EST after autumn DST transition
]) {
  test(`OPRA underlying reference requests only completed Alpaca IEX daily bars at ${new Date(fixedNow).toISOString()}`, async () => {
    let request: any;
    const provider = createAlpacaIexUnderlyingSpotProvider(alpacaStub(async (input) => {
      request = input;
      const latestTimestamp = Date.parse(input.end) - 60 * 60_000;
      return {
        feed: 'iex' as const,
        bars: [
          { timestampMs: latestTimestamp - 86_400_000, close: 100 },
          { timestampMs: latestTimestamp, close: 102 },
          { timestampMs: latestTimestamp + 60_000, close: 0 },
          { timestampMs: latestTimestamp - 2 * 86_400_000, close: Number.NaN },
        ],
      };
    }), () => fixedNow);

    const result = await provider('AAPL');
    assert.equal(result.symbol, 'AAPL');
    assert.equal(result.price, 102);
    assert.equal(result.source, 'ALPACA_IEX_1D_CLOSE');
    assert.ok(request);
    assert.equal(request.symbol, 'AAPL');
    assert.equal(request.limit, 20);
    assert.equal(Date.parse(request.start), Date.parse(request.end) - 10 * 86_400_000);
    assert.equal(newYorkDate(Date.parse(request.end)) < newYorkDate(fixedNow), true);
    assert.equal(Date.parse(request.end) < fixedNow, true);
  });
}

test('OPRA underlying reference fails closed when Alpaca IEX has no valid close', async () => {
  const provider = createAlpacaIexUnderlyingSpotProvider(alpacaStub(async () => ({
    feed: 'iex' as const,
    bars: [{ timestampMs: 1, close: 0 }],
  })));
  await assert.rejects(() => provider('MSFT'), /Alpaca IEX returned no valid underlying reference price/);
});
