import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_OPRA_UNIVERSE_15,
  createInMemoryOpraSnapshotStore,
  createOpraForwardSnapshotRecorder,
  resolveNewYorkSessionSlot,
  verifyOpraSnapshotRecord,
} from './opraSnapshotRecorder.ts';
import { createOpraSnapshotsRouter } from '../routes/opraSnapshots.ts';
import { createMarketDataService } from './marketData.ts';

test('resolveNewYorkSessionSlot classifies OPEN, MIDDAY, CLOSE, and MANUAL in America/New_York', () => {
  // 2026-12-01T15:00:00Z = 10:00 EST (OPEN)
  assert.equal(resolveNewYorkSessionSlot(Date.parse('2026-12-01T15:00:00.000Z')).slot, 'OPEN');
  // 2026-12-01T17:30:00Z = 12:30 EST (MIDDAY)
  assert.equal(resolveNewYorkSessionSlot(Date.parse('2026-12-01T17:30:00.000Z')).slot, 'MIDDAY');
  // 2026-12-01T20:45:00Z = 15:45 EST (CLOSE)
  assert.equal(resolveNewYorkSessionSlot(Date.parse('2026-12-01T20:45:00.000Z')).slot, 'CLOSE');
  // 2026-12-01T23:00:00Z = 18:00 EST (MANUAL)
  assert.equal(resolveNewYorkSessionSlot(Date.parse('2026-12-01T23:00:00.000Z')).slot, 'MANUAL');
});

test('OPRA recorder filters DTE 3-60 and ±25% moneyness, batches <=100, merges OI + spot provenance, and verifies SHA-256', async () => {
  const nowMs = Date.parse('2026-12-01T15:10:00.000Z');
  const batchSizes: number[] = [];
  const store = createInMemoryOpraSnapshotStore();

  const recorder = createOpraForwardSnapshotRecorder({
    store,
    now: () => nowMs,
    getUnderlyingSpot: async (symbol) => ({
      symbol,
      price: 200,
      source: 'YAHOO_FINANCE_1D_CLOSE',
      timestamp: '2026-12-01T15:09:00.000Z',
    }),
    getOptionContracts: async ({ underlying, type }) => {
      if (type === 'put') {
        return [
          {
            id: 'c1',
            symbol: `${underlying}261218P00190000`,
            name: `${underlying} 190P`,
            underlying_symbol: underlying,
            expiration_date: '2026-12-18',
            type: 'put',
            strike_price: 190,
            close_price: 2.1,
            open_interest: 4200,
            tradable: true,
          },
          // Out of ±25% moneyness band -> must be filtered out
          {
            id: 'c2',
            symbol: `${underlying}261218P00120000`,
            name: `${underlying} 120P`,
            underlying_symbol: underlying,
            expiration_date: '2026-12-18',
            type: 'put',
            strike_price: 120,
            close_price: 0.1,
            open_interest: 10,
            tradable: true,
          },
          // DTE > 60 -> must be filtered out
          {
            id: 'c3',
            symbol: `${underlying}270618P00195000`,
            name: `${underlying} 195P far`,
            underlying_symbol: underlying,
            expiration_date: '2027-06-18',
            type: 'put',
            strike_price: 195,
            close_price: 8.5,
            open_interest: 100,
            tradable: true,
          },
        ];
      }
      return [
        {
          id: 'c4',
          symbol: `${underlying}261218C00210000`,
          name: `${underlying} 210C`,
          underlying_symbol: underlying,
          expiration_date: '2026-12-18',
          type: 'call',
          strike_price: 210,
          close_price: 2.4,
          open_interest: 5100,
          tradable: true,
        },
      ];
    },
    getOptionSnapshots: async ({ symbols, feed }) => {
      batchSizes.push(symbols.length);
      return {
        feed,
        fetchedAt: new Date(nowMs).toISOString(),
        snapshots: symbols.map((symbol) => ({
          symbol,
          feed,
          bidPrice: 2.05,
          askPrice: 2.15,
          bidSize: 15,
          askSize: 20,
          quoteTimestamp: '2026-12-01T15:09:50.000Z',
          quoteAgeMs: 10_000,
          spreadPercent: 4.7619,
          delta: symbol.includes('P') ? -0.31 : 0.34,
          gamma: 0.03,
          theta: -0.05,
          vega: 0.14,
          impliedVolatility: 0.28,
          tradePrice: 2.1,
          tradeSize: 5,
          tradeTimestamp: '2026-12-01T15:09:40.000Z',
          quoteStatus: 'FRESH' as const,
          isUsable: true,
        })),
      };
    },
  });

  // 15 underlyings * 2 eligible contracts = 30 contracts (and if >100, batching splits <=100)
  const firstRun = await recorder.recordSession({
    symbols: [...DEFAULT_OPRA_UNIVERSE_15],
    feed: 'opra',
  });

  assert.equal(firstRun.saved, true);
  assert.equal(firstRun.duplicate, false);
  assert.equal(firstRun.record.feed, 'opra');
  assert.equal(firstRun.record.sessionSlot, 'OPEN');
  assert.equal(firstRun.record.calibrationEligible, true);
  assert.equal(firstRun.record.dataQualityStatus, 'OK');
  assert.equal(firstRun.record.snapshotCount, 30);
  assert.ok(batchSizes.every((size) => size >= 1 && size <= 100));
  assert.equal(verifyOpraSnapshotRecord(firstRun.record), true);

  const sample = firstRun.record.contracts[0];
  assert.equal(sample.openInterest, sample.optionType === 'PUT' ? 4200 : 5100);
  assert.equal(sample.underlyingPrice, 200);
  assert.equal(sample.underlyingSource, 'YAHOO_FINANCE_1D_CLOSE');
  assert.ok(sample.dte >= 3 && sample.dte <= 60);
  assert.ok(Math.abs(sample.moneynessPct) <= 0.25);

  // Re-running on identical immutable snapshot detects duplicate by digest/recordId
  const duplicateRun = await recorder.recordSession({
    symbols: [...DEFAULT_OPRA_UNIVERSE_15],
    feed: 'opra',
  });
  assert.equal(duplicateRun.saved, false);
  assert.equal(duplicateRun.duplicate, true);
});

test('OPRA recorder flags indicative feed and excludes it from OPRA spread/liquidity calibration', async () => {
  const nowMs = Date.parse('2026-12-01T17:30:00.000Z');
  const store = createInMemoryOpraSnapshotStore();
  const recorder = createOpraForwardSnapshotRecorder({
    store,
    now: () => nowMs,
    getUnderlyingSpot: async (symbol) => ({
      symbol,
      price: 500,
      source: 'YAHOO_FINANCE_1D_CLOSE',
      timestamp: '2026-12-01T17:29:00.000Z',
    }),
    getOptionContracts: async ({ underlying, type }) =>
      type === 'put'
        ? [
            {
              id: 'spy-p',
              symbol: `${underlying}261218P00490000`,
              name: `${underlying} 490P`,
              underlying_symbol: underlying,
              expiration_date: '2026-12-18',
              type: 'put',
              strike_price: 490,
              close_price: 3.1,
              open_interest: 9000,
              tradable: true,
            },
          ]
        : [],
    getOptionSnapshots: async ({ symbols }) => ({
      feed: 'indicative',
      fetchedAt: new Date(nowMs).toISOString(),
      snapshots: symbols.map((symbol) => ({
        symbol,
        feed: 'indicative' as const,
        bidPrice: 3.0,
        askPrice: 3.2,
        bidSize: 5,
        askSize: 5,
        quoteTimestamp: '2026-12-01T17:29:45.000Z',
        quoteAgeMs: 15_000,
        spreadPercent: 6.45,
        delta: -0.28,
        gamma: 0.02,
        theta: -0.06,
        vega: 0.2,
        impliedVolatility: 0.21,
        tradePrice: 3.1,
        tradeSize: 1,
        tradeTimestamp: '2026-12-01T17:29:30.000Z',
        quoteStatus: 'FRESH' as const,
        isUsable: true,
      })),
    }),
  });

  const outcome = await recorder.recordSession({ symbols: ['SPY'], feed: 'indicative' });
  assert.equal(outcome.record.feed, 'indicative');
  assert.equal(outcome.record.calibrationEligible, false);
  assert.equal(outcome.record.dataQualityStatus, 'INDICATIVE_ONLY');
  assert.ok(outcome.record.calibrationExclusionReasons.includes('INDICATIVE_FEED_EXCLUDED_FROM_OPRA_CALIBRATION'));
  assert.equal(outcome.eligibleForCalibrationCount, 0);
  assert.equal(outcome.indicativeExcludedCount, 1);
  assert.equal(outcome.record.contracts[0].calibrationEligible, false);
});

test('OPRA snapshots router fails closed when Alpaca Paper is unconfigured and lists records', async () => {
  const store = createInMemoryOpraSnapshotStore();
  const marketData = createMarketDataService({ fetchYahooDataOverride: async () => [] });
  const app = express();
  app.use(express.json());
  app.use(
    createOpraSnapshotsRouter({
      alpaca: {
        getConfig: () => ({ configured: false, message: 'Alpaca credentials missing' }),
        getHistoricalEquityBars: async () => ({ feed: 'iex' as const, bars: [] }),
        getOptionContracts: async () => [],
        getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt: '', snapshots: [] }),
      },
      marketData,
      store,
    }),
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (server.address() as AddressInfo).port;
    const postRes = await fetch(`http://127.0.0.1:${port}/api/research/opra-snapshots/record`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(postRes.status, 503);

    const getRes = await fetch(`http://127.0.0.1:${port}/api/research/opra-snapshots`);
    assert.equal(getRes.status, 200);
    const body = (await getRes.json()) as any;
    assert.equal(body.defaultUniverse.length, 15);
    assert.equal(body.count, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test('OPRA snapshots router falls back to indicative when feed omitted and OPRA agreement is not signed, but fails closed when feed=opra is explicit', async () => {
  const nowMs = Date.parse('2026-12-01T15:15:00.000Z');
  const store = createInMemoryOpraSnapshotStore();
  const marketData = createMarketDataService();

  const requestedFeeds: Array<'opra' | 'indicative'> = [];
  const app = express();
  app.use(express.json());
  app.use(
    createOpraSnapshotsRouter({
      now: () => nowMs,
      alpaca: {
        getConfig: () => ({ configured: true, message: 'Paper OK' }),
        getHistoricalEquityBars: async ({ symbol }) => ({
          feed: 'iex' as const,
          bars: [{
            timestampMs: Date.parse('2026-11-30T05:00:00.000Z'),
            open: 199,
            high: 201,
            low: 198,
            close: 200,
            volume: 1_000_000,
          }],
        }),
        getOptionContracts: async ({ underlying, type }) =>
          type === 'put'
            ? [
                {
                  id: 'p1',
                  symbol: `${underlying}261218P00190000`,
                  name: `${underlying} 190P`,
                  underlying_symbol: underlying,
                  expiration_date: '2026-12-18',
                  type: 'put',
                  strike_price: 190,
                  close_price: 2.0,
                  open_interest: 1200,
                  tradable: true,
                },
              ]
            : [],
        getOptionSnapshots: async ({ symbols, feed = 'opra' }) => {
          requestedFeeds.push(feed);
          if (feed === 'opra') {
            throw new Error('OPRA agreement is not signed');
          }
          return {
            feed: 'indicative',
            fetchedAt: new Date(nowMs).toISOString(),
            snapshots: symbols.map((symbol) => ({
              symbol,
              feed: 'indicative',
              bidPrice: 1.95,
              askPrice: 2.05,
              bidSize: 10,
              askSize: 10,
              quoteTimestamp: '2026-12-01T15:14:50.000Z',
              quoteAgeMs: 10_000,
              spreadPercent: 5.0,
              delta: -0.3,
              gamma: 0.03,
              theta: -0.05,
              vega: 0.12,
              impliedVolatility: 0.25,
              tradePrice: 2.0,
              tradeSize: 4,
              tradeTimestamp: '2026-12-01T15:14:40.000Z',
              quoteStatus: 'FRESH',
              isUsable: true,
            })),
          };
        },
      },
      marketData,
      store,
    }),
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (server.address() as AddressInfo).port;

    // 1. Omitted feed -> tries opra, falls back cleanly to indicative with calibrationEligible=false
    const autoRes = await fetch(`http://127.0.0.1:${port}/api/research/opra-snapshots/record`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbols: ['AAPL'], sessionSlot: 'MANUAL' }),
    });
    assert.equal(autoRes.status, 201);
    const autoBody = (await autoRes.json()) as any;
    assert.deepEqual(requestedFeeds, ['opra', 'indicative']);
    assert.equal(autoBody.fallbackFromOpra, true);
    assert.match(autoBody.opraUnavailableReason, /OPRA agreement is not signed/);
    assert.equal(autoBody.record.feed, 'indicative');
    assert.equal(autoBody.record.calibrationEligible, false);
    assert.equal(autoBody.record.dataQualityStatus, 'INDICATIVE_ONLY');
    assert.equal(autoBody.eligibleForCalibrationCount, 0);
    assert.equal(autoBody.indicativeExcludedCount, 1);

    // 2. Explicit feed: 'opra' -> fails closed with 502 (does not silently substitute indicative)
    const strictRes = await fetch(`http://127.0.0.1:${port}/api/research/opra-snapshots/record`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbols: ['AAPL'], feed: 'opra', sessionSlot: 'MANUAL' }),
    });
    assert.equal(strictRes.status, 502);
    const strictBody = (await strictRes.json()) as any;
    assert.equal(strictBody.code, 'OPRA_CAPTURE_FAILED');
    assert.match(strictBody.error, /OPRA agreement is not signed/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

