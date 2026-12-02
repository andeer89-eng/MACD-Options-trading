import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { createOptimizerRouter } from './optimizer.ts';
import type { Candle } from '../../src/utils/trullasStrategy.ts';

function makeBars(count = 70) {
  const bars = [];
  const end = Date.UTC(2026, 11, 1, 21, 0, 0);
  for (let index = 0; index < count; index++) {
    const timestampMs = end - (count - index - 1) * 86_400_000;
    const close = 150 + index * 0.08 + Math.sin(index / 4) * 1.6;
    const open = close - 0.2;
    bars.push({
      timestampMs,
      open,
      high: Math.max(open, close) + 0.8,
      low: Math.min(open, close) - 0.8,
      close,
      volume: 1_000_000 + index * 100,
    });
  }
  return bars;
}

async function withServer(app: express.Express, fn: (baseUrl: string) => Promise<void>) {
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port.');
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test('daily stock backtests use Alpaca Paper IEX bars and return a verifiable provenance manifest', async () => {
  const bars = makeBars();
  let yahooCalls = 0;
  const marketData = {
    incrementApiRequests() {},
    async fetchYahooData(): Promise<Candle[]> {
      yahooCalls++;
      throw new Error('Yahoo fallback must not run when Alpaca Paper is configured.');
    },
  } as any;
  const alpaca = {
    async getStatus() {
      return { configured: true, mode: 'PAPER', paperEndpoint: 'https://paper-api.alpaca.markets' };
    },
    async getHistoricalEquityBars(input: { symbol: string; start: string; end: string }) {
      assert.equal(input.symbol, 'AAPL');
      assert.ok(Date.parse(input.start) < Date.parse(input.end));
      return {
        symbol: 'AAPL',
        timeframe: '1Day' as const,
        feed: 'iex' as const,
        adjustment: 'all' as const,
        timezone: 'UTC' as const,
        fetchedAt: '2026-12-02T18:00:00.000Z',
        start: input.start,
        end: input.end,
        bars,
        complete: true,
      };
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createOptimizerRouter(marketData, alpaca as any));
  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/api/backtest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'AAPL',
        timeframe: '1d',
        range: '3mo',
        initialBalance: 10_000,
        riskPerTradePct: 1,
        targetMode: 'tranches',
        minQualityScore: 55,
        strategyMode: 'ttm_squeeze_stack',
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as any;
    assert.equal(body.mode, 'PAPER');
    assert.equal(body.manifestVerification?.valid, true);
    assert.equal(body.manifest?.dataProvenance?.provider, 'ALPACA_PAPER_IEX');
    assert.equal(body.manifest?.dataProvenance?.adjustmentMode, 'TOTAL_RETURN');
    assert.equal(body.manifest?.dataQualityEligible, true);
    assert.equal(body.dataQualityEligible, true);
    assert.equal(body.manifest?.marketUniverse[0], 'AAPL');
    assert.equal(body.manifest?.candleCount, bars.length);
    assert.equal(yahooCalls, 0);
  });
});

test('daily stock backtest blocks incomplete Alpaca history instead of silently switching providers', async () => {
  let yahooCalls = 0;
  const marketData = {
    incrementApiRequests() {},
    async fetchYahooData(): Promise<Candle[]> {
      yahooCalls++;
      return makeBars().map(bar => ({
        timestamp: bar.timestampMs,
        dateStr: new Date(bar.timestampMs).toISOString().slice(0, 10),
        open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
      }));
    },
  } as any;
  const alpaca = {
    async getStatus() {
      return { configured: true, mode: 'PAPER', paperEndpoint: 'https://paper-api.alpaca.markets' };
    },
    async getHistoricalEquityBars() {
      return {
        symbol: 'AAPL', timeframe: '1Day' as const, feed: 'iex' as const,
        adjustment: 'all' as const, timezone: 'UTC' as const,
        fetchedAt: new Date().toISOString(), start: '', end: '',
        bars: makeBars().slice(0, 24), complete: false,
      };
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createOptimizerRouter(marketData, alpaca as any));
  await withServer(app, async baseUrl => {
    const response = await fetch(`${baseUrl}/api/backtest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'AAPL', timeframe: '1d', range: '3mo' }),
    });
    assert.equal(response.status, 503);
    const body = await response.json() as any;
    assert.equal(body.code, 'ALPACA_PAPER_HISTORY_INCOMPLETE');
    assert.equal(yahooCalls, 0);
  });
});
