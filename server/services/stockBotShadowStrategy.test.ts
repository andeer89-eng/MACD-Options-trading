import test from 'node:test';
import assert from 'node:assert/strict';
import { createStockBotShadowStrategy, selectClosedValidDailyCandles } from './stockBotShadowStrategy.ts';
import { replayStockShadowRun } from './stockBotShadowReplay.ts';
import { createShadowInputManifest, digestShadowInput } from './shadowInputManifest.ts';

const candles = Array.from({ length: 80 }, (_, index) => ({
  timestamp: 1_700_000_000 + index * 86_400,
  open: 100 + index * 0.5,
  high: 101 + index * 0.5,
  low: 99 + index * 0.5,
  close: 100 + index * 0.5,
  volume: 1_000_000 + index * 1000,
}));

function overview(overrides: Record<string, unknown> = {}) {
  return {
    configured: true,
    mode: 'PAPER',
    fetchedAt: '2026-11-28T12:00:00.000Z',
    account: {
      equity: 100_000, buying_power: 100_000, cash: 100_000,
      day_pnl: 0, day_pnl_pct: 0, options_buying_power: 0,
      options_approved_level: 0, pattern_day_trader: false,
      trading_blocked: false, account_blocked: false, trade_suspended_by_user: false,
    },
    positions: [],
    equityPositions: [],
    optionPositions: [],
    orders: [],
    fills: [],
    portfolioHistory: [],
    orderHistoryComplete: true,
    portfolioHistoryComplete: true,
    fillHistoryComplete: true,
    ...overrides,
  };
}

test('stock shadow strategy returns a blocked result when Alpaca Paper is unavailable', async () => {
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview({ configured: false, account: null }),
    fetchCandles: async () => candles,
    getMarketHealth: async () => null,
    now: () => Date.parse('2026-11-28T12:00:00.000Z'),
  });
  const result = await strategy.evaluate({});
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.reason, 'ALPACA_PAPER_UNAVAILABLE');
});

test('stock shadow strategy blocks incomplete broker history and never submits orders', async () => {
  let candleCalls = 0;
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview({ orderHistoryComplete: false }),
    fetchCandles: async () => { candleCalls++; return candles; },
    getMarketHealth: async () => null,
  });
  const result = await strategy.evaluate({});
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.reason, 'INCOMPLETE_BROKER_SNAPSHOT');
  assert.equal(candleCalls, 0);
});

test('stock shadow strategy evaluates only normalized symbols and remains read-only', async () => {
  const requested: string[] = [];
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview(),
    fetchCandles: async (symbol) => { requested.push(symbol); return candles; },
    getMarketHealth: async () => null,
    now: () => Date.parse('2026-11-28T12:00:00.000Z'),
  });
  const result = await strategy.evaluate({
    symbols: ['aapl', 'AAPL', 'bad symbol', 'NVDA'],
    maxOpenPositions: 3,
    riskPerTradePercent: 1,
  });
  assert.deepEqual(requested, ['AAPL', 'NVDA']);
  assert.equal(result.mode, 'SHADOW');
  assert.equal(result.assetClass, 'STOCK');
  assert.equal(result.execution.ordersSubmitted, 0);
  assert.equal(result.execution.brokerSideEffects, false);
  assert.equal(result.scan.evaluatedSymbols, 2);
  assert.equal(result.configDigest.length, 64);
  assert.equal(result.inputManifest!.schemaVersion, 1);
  assert.equal(result.inputManifest!.assetClass, 'STOCK');
  assert.equal(result.inputManifest!.strategyVersion, 'SERVER_STOCK_SHADOW_V3');
  assert.equal(result.inputManifest!.configDigest, result.configDigest);
  assert.equal(result.inputManifest!.marketDataDigest.length, 64);
  assert.equal(result.inputManifest!.brokerSnapshotDigest.length, 64);
  assert.equal(result.replayInputs!.schemaVersion, 1);
  assert.equal(result.replayInputs!.assetClass, 'STOCK');
  assert.equal(result.replayInputs!.strategyVersion, 'SERVER_STOCK_SHADOW_V3');
  assert.equal((result.replayInputs!.marketData as any).symbols[0].symbol, 'AAPL');
  assert.equal((result.replayInputs!.marketData as any).symbols[0].rawCandles.length, candles.length);
  assert.equal((result.replayInputs!.brokerSnapshot as any).account.account_number, undefined);
});

test('stock shadow strategy isolates per-symbol data failures', async () => {
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview(),
    fetchCandles: async (symbol) => {
      if (symbol === 'AAPL') throw new Error('provider timeout');
      return candles;
    },
    getMarketHealth: async () => null,
  });
  const result = await strategy.evaluate({ symbols: ['AAPL', 'NVDA'] });
  assert.equal(result.status, 'EVALUATED');
  assert.equal(result.scan.evaluatedSymbols, 1);
  assert.deepEqual(result.scan.errors, [{ symbol: 'AAPL', error: 'provider timeout' }]);
});

test('stock shadow strategy excludes potentially incomplete daily bars', async () => {
  const now = Date.parse('2026-11-28T12:00:00.000Z');
  const mixed = [
    ...candles,
    {
      timestamp: now - 60 * 60 * 1000,
      open: 140, high: 141, low: 139, close: 140, volume: 1_000_000,
    },
  ];
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview(),
    fetchCandles: async () => mixed,
    getMarketHealth: async () => null,
    now: () => now,
  });
  const result = await strategy.evaluate({ symbols: ['AAPL'] });
  assert.equal(result.status, 'EVALUATED');
  assert.equal(result.scan.evaluatedSymbols, 1);
});

test('stock shadow strategy rejects malformed OHLC and non-monotonic candle data', async () => {
  const malformed = candles.map((candle, index) => index === 10
    ? { ...candle, high: candle.low - 1 }
    : candle);
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview(),
    fetchCandles: async () => malformed,
    getMarketHealth: async () => null,
    now: () => Date.parse('2026-11-28T12:00:00.000Z'),
  });
  const result = await strategy.evaluate({ symbols: ['AAPL'] });
  assert.equal(result.scan?.evaluatedSymbols, 0);
  assert.equal(result.scan?.errors[0].error, 'INSUFFICIENT_CANDLES');
  const replayInputs = result.replayInputs!;
  const { replayInputs: _replayInputs, ...journalResult } = result;
  const record = {
    startedAt: result.startedAt,
    resultDigest: digestShadowInput(journalResult),
    result: journalResult,
  };
  assert.equal((replayInputs.marketData as any).symbols[0].rawCandles.length, malformed.length);
  const replay = await replayStockShadowRun(record, replayInputs as any);
  assert.equal(replay.matched, true);
  assert.deepEqual(replay.result, journalResult);
});

test('STOCK shadow strategy records Confluence 360° and ML4T 1D causal profiles with exact replay parity', async () => {
  const base = Date.parse('2026-11-28T12:00:00.000Z');
  const times = [base, base + 1_000, base + 2_000, base + 3_000, base + 4_000, base + 5_000, base + 6_000, base + 7_000];
  let clockIndex = 0;
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview(),
    fetchCandles: async () => candles,
    getMarketHealth: async () => null,
    now: () => times[clockIndex++],
  });
  const evaluated = await strategy.evaluate({ symbols: ['NVDA', 'AAPL'] });
  assert.equal(evaluated.status, 'EVALUATED');
  assert.equal(Array.isArray(evaluated.scan.confluenceProfiles), true);
  assert.equal(evaluated.scan.confluenceProfiles.length, 2);
  const firstProfile = evaluated.scan.confluenceProfiles[0];
  assert.equal(typeof firstProfile.overallScore, 'number');
  assert.equal(typeof firstProfile.ml4tScore, 'number');
  assert.equal(firstProfile.ml4tTotalEvaluated, 8);
  assert.equal(typeof firstProfile.ml4tEdgeDeltaPts, 'number');

  const replayInputs = evaluated.replayInputs!;
  const { replayInputs: _replayInputs, ...journalResult } = evaluated;
  const record = {
    startedAt: evaluated.startedAt,
    resultDigest: digestShadowInput(journalResult),
    result: journalResult,
  };
  const replay = await replayStockShadowRun(record, replayInputs as any);
  assert.equal(replay.matched, true);
  assert.deepEqual(replay.result, journalResult);
});



test('stock input manifest fingerprints queue and active-memory inputs omitted by the legacy config digest', async () => {
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview(),
    fetchCandles: async () => candles,
    getMarketHealth: async () => null,
    now: () => Date.parse('2026-11-28T12:00:00.000Z'),
  });
  const baseline = await strategy.evaluate({ symbols: ['AAPL'] });
  const queued = await strategy.evaluate({
    symbols: ['AAPL'],
    queuedCandidates: [{ symbol: 'NVDA', score: 91, reason: 'watchlist' }],
  });
  const memory = await strategy.evaluate({
    symbols: ['AAPL'],
    activeMemory: { version: 2, regimes: { TRENDING: { sampleSize: 12 } } },
  });
  assert.notEqual(baseline.inputManifest!.configDigest, queued.inputManifest!.configDigest);
  assert.notEqual(baseline.inputManifest!.configDigest, memory.inputManifest!.configDigest);
  assert.equal(baseline.inputManifest!.marketDataDigest, queued.inputManifest!.marketDataDigest);
});


test('STOCK shadow replay reproduces the exact journaled result from its immutable snapshot', async () => {
  const base = Date.parse('2026-11-28T12:00:00.000Z');
  const times = [base, base + 1_000, base + 2_000, base + 3_000, base + 4_000, base + 5_000];
  let clockIndex = 0;
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview(),
    fetchCandles: async () => candles,
    getMarketHealth: async () => null,
    now: () => times[clockIndex++],
  });
  const evaluated = await strategy.evaluate({
    symbols: ['AAPL'],
    maxOpenPositions: 3,
    riskPerTradePercent: 1,
  });
  assert.equal(evaluated.status, 'EVALUATED');
  const replayInputs = evaluated.replayInputs!;
  const { replayInputs: _replayInputs, ...journalResult } = evaluated;
  const record = {
    startedAt: evaluated.startedAt,
    resultDigest: digestShadowInput(journalResult),
    result: journalResult,
  };
  const replay = await replayStockShadowRun(record, replayInputs as any);
  assert.equal(replay.matched, true);
  assert.equal(replay.replayResultDigest, record.resultDigest);
  assert.deepEqual(replay.result, journalResult);

  const legacySnapshot = structuredClone(replayInputs) as any;
  legacySnapshot.strategyVersion = 'SERVER_STOCK_SHADOW_V2';
  legacySnapshot.marketData.symbols = legacySnapshot.marketData.symbols.map((item: any) => {
    const { rawCandles, ...metadata } = item;
    return {
      ...metadata,
      candles: selectClosedValidDailyCandles(rawCandles, item.candleAsOfMs),
    };
  });
  const legacyManifest = createShadowInputManifest({
    assetClass: 'STOCK',
    strategyVersion: 'SERVER_STOCK_SHADOW_V2',
    capturedAt: legacySnapshot.capturedAt,
    config: legacySnapshot.config,
    brokerSnapshot: legacySnapshot.brokerSnapshot,
    marketData: legacySnapshot.marketData,
    marketHealth: legacySnapshot.marketHealth,
  });
  const legacyResult = {
    ...journalResult,
    source: 'SERVER_STOCK_SHADOW_V2',
    configDigest: legacyManifest.configDigest,
    inputManifest: legacyManifest,
  };
  const legacyRecord = {
    ...record,
    result: legacyResult,
    resultDigest: digestShadowInput(legacyResult),
  };
  const legacyReplay = await replayStockShadowRun(legacyRecord, legacySnapshot);
  assert.equal(legacyReplay.matched, true);
  assert.deepEqual(legacyReplay.result, legacyResult);

  const tamperedSnapshot = structuredClone(replayInputs) as any;
  tamperedSnapshot.marketData.evaluationTimes.candidateNowMs += 1;
  await assert.rejects(
    () => replayStockShadowRun(record, tamperedSnapshot),
    /failed integrity verification/,
  );

  const alteredJournalResult = {
    ...journalResult,
    decisions: {
      ...(journalResult.decisions as any),
      ordersToPlace: [{ symbol: 'MSFT', side: 'buy' }],
    },
  };
  const alteredRecord = {
    ...record,
    result: alteredJournalResult,
    resultDigest: digestShadowInput(alteredJournalResult),
  };
  const mismatch = await replayStockShadowRun(alteredRecord, replayInputs as any);
  assert.equal(mismatch.matched, false);
});


test('STOCK replay preserves recorded per-symbol provider failures without refetching', async () => {
  const base = Date.parse('2026-11-28T12:00:00.000Z');
  const times = [base, base + 1_000, base + 2_000, base + 3_000];
  let clockIndex = 0;
  const strategy = createStockBotShadowStrategy({
    getOverview: async () => overview(),
    fetchCandles: async () => { throw new Error('provider timeout'); },
    getMarketHealth: async () => null,
    now: () => times[clockIndex++],
  });
  const evaluated = await strategy.evaluate({ symbols: ['AAPL'] });
  assert.equal(evaluated.status, 'EVALUATED');
  assert.deepEqual(evaluated.scan.errors, [{ symbol: 'AAPL', error: 'provider timeout' }]);
  const replayInputs = evaluated.replayInputs!;
  const { replayInputs: _replayInputs, ...journalResult } = evaluated;
  const record = {
    startedAt: evaluated.startedAt,
    resultDigest: digestShadowInput(journalResult),
    result: journalResult,
  };
  const replay = await replayStockShadowRun(record, replayInputs as any);
  assert.equal(replay.matched, true);
  assert.deepEqual(replay.result, journalResult);
});
