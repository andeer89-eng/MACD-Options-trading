import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlpacaIexUnderlyingSpotProvider } from './opraSnapshots.ts';

test('OPRA underlying reference uses the newest valid Alpaca IEX daily close', async () => {
  const nowMs = Date.parse('2026-12-02T20:00:00.000Z');
  let request: any;
  const provider = createAlpacaIexUnderlyingSpotProvider({
    async getHistoricalEquityBars(input: any) {
      request = input;
      return {
        feed: 'iex' as const,
        bars: [
          { timestampMs: nowMs - 2 * 86_400_000, close: 100 },
          { timestampMs: nowMs - 86_400_000, close: 102 },
          { timestampMs: nowMs, close: 0 },
          { timestampMs: nowMs - 3 * 86_400_000, close: Number.NaN },
        ],
      };
    },
  } as any, () => nowMs);

  const result = await provider('AAPL');
  assert.equal(result.symbol, 'AAPL');
  assert.equal(result.price, 102);
  assert.equal(result.source, 'ALPACA_IEX_1D_CLOSE');
  assert.equal(result.timestamp, new Date(nowMs - 86_400_000).toISOString());
  assert.equal(request.symbol, 'AAPL');
  assert.equal(request.limit, 20);
  assert.equal(Date.parse(request.start), nowMs - 10 * 86_400_000);
  assert.equal(Date.parse(request.end), nowMs + 60_000);
});

test('OPRA underlying reference fails closed when Alpaca IEX has no valid close', async () => {
  const provider = createAlpacaIexUnderlyingSpotProvider({
    async getHistoricalEquityBars() {
      return { feed: 'iex' as const, bars: [{ timestampMs: 1, close: 0 }] };
    },
  } as any, () => 1_800_000_000_000);

  await assert.rejects(() => provider('MSFT'), /Alpaca IEX returned no valid underlying reference price/);
});
