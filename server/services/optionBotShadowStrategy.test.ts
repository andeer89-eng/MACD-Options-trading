import test from 'node:test';
import assert from 'node:assert/strict';
import { createOptionBotShadowStrategy } from './optionBotShadowStrategy.ts';
import { replayOptionShadowRun } from './optionBotShadowReplay.ts';
import { createShadowInputManifest, digestShadowInput } from './shadowInputManifest.ts';
import { analyzeTradingWarzSetup } from '../../src/utils/tradingWarzEngine.ts';
import { analyzeMarketStructuralContext } from '../../src/utils/marketStructuralContext.ts';

const nowMs = Date.parse('2026-11-28T12:00:00.000Z');
const underlyingCandles = (() => {
  const start = Date.parse('2026-08-01T20:00:00.000Z');
  const bars = Array.from({ length: 90 }, (_, index) => {
    const close = 98 + index * 0.025;
    const open = close - 0.1;
    return {
      timestamp: start + index * 86_400_000,
      dateStr: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
      open,
      high: close + 0.8,
      low: open - 0.8,
      close,
      volume: 12_000_000,
    };
  });
  bars[87] = { ...bars[87], open: 100, high: 102, low: 98, close: 101 };
  bars[88] = { ...bars[88], open: 100, high: 106, low: 95, close: 104 };
  bars[89] = { ...bars[89], open: 101, high: 103, low: 99, close: 100.2 };
  return bars;
})();

function createTestStrategy(dependencies: any) {
  return createOptionBotShadowStrategy({
    getUnderlyingCandles: async () => underlyingCandles,
    ...dependencies,
  });
}

const fetchedAt = new Date(nowMs).toISOString();

function overview(overrides: Record<string, unknown> = {}) {
  return {
    configured: true,
    mode: 'PAPER',
    fetchedAt,
    account: {
      id: 'paper-account',
      account_number: 'PA-TEST',
      status: 'ACTIVE',
      currency: 'USD',
      cash: 100_000,
      buying_power: 100_000,
      options_buying_power: 100_000,
      options_approved_level: 2,
      equity: 100_000,
      last_equity: 100_000,
      day_pnl: 0,
      day_pnl_pct: 0,
      pattern_day_trader: false,
      trading_blocked: false,
      account_blocked: false,
      trade_suspended_by_user: false,
    },
    positions: [],
    equityPositions: [],
    optionPositions: [],
    orders: [],
    fills: [],
    portfolioHistory: [
      { timestamp: Math.floor((nowMs - 31 * 86_400_000) / 1000), equity: 100_000 },
      { timestamp: Math.floor((nowMs - 8 * 86_400_000) / 1000), equity: 100_000 },
    ],
    orderHistoryComplete: true,
    portfolioHistoryComplete: true,
    fillHistoryComplete: true,
    ...overrides,
  };
}

const contract = {
  id: 'contract-1',
  symbol: 'AAPL261218P00010000',
  name: 'AAPL 2026-12-18 10 Put',
  underlying_symbol: 'AAPL',
  expiration_date: '2026-12-18',
  type: 'put' as const,
  strike_price: 10,
  close_price: 2.5,
  open_interest: 1000,
  tradable: true,
};

const quote = {
  symbol: contract.symbol,
  feed: 'opra' as const,
  bidPrice: 2.4,
  askPrice: 2.6,
  bidSize: 10,
  askSize: 12,
  quoteTimestamp: fetchedAt,
  quoteAgeMs: 1000,
  spreadPercent: 8,
  delta: -0.12,
  gamma: 0.01,
  theta: -0.03,
  vega: 0.08,
  impliedVolatility: 0.28,
  tradePrice: 2.5,
  tradeSize: 1,
  tradeTimestamp: fetchedAt,
  quoteStatus: 'FRESH' as const,
  isUsable: true,
};

test('option shadow blocks when Alpaca Paper is unavailable', async () => {
  const strategy = createTestStrategy({
    getOverview: async () => overview({ configured: false, account: null }),
    getOptionContracts: async () => [contract],
    getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt, snapshots: [quote] }),
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const result = await strategy.evaluate({});
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.reason, 'ALPACA_PAPER_UNAVAILABLE');
  assert.equal(result.execution.ordersSubmitted, 0);
});

test('option shadow fails closed when any broker history is incomplete', async () => {
  let contractCalls = 0;
  const strategy = createTestStrategy({
    getOverview: async () => overview({ fillHistoryComplete: false }),
    getOptionContracts: async () => { contractCalls++; return [contract]; },
    getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt, snapshots: [quote] }),
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const result = await strategy.evaluate({});
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.reason, 'INCOMPLETE_BROKER_SNAPSHOT');
  assert.equal(contractCalls, 0);
});

test('option shadow requires fresh OPRA quotes and remains read-only', async () => {
  const requested: string[] = [];
  const requestedCandleSymbols: string[] = [];
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    getUnderlyingCandles: async (symbol: string) => {
      requestedCandleSymbols.push(symbol);
      return underlyingCandles;
    },
    getOptionContracts: async (params: { underlying: string; type: 'put'; minDte: number; maxDte: number; maxStrike: number; limit: number }) => {
      requested.push(params.underlying);
      return [contract];
    },
    getOptionSnapshots: async (params: { symbols: string[]; feed: 'opra' }) => {
      assert.deepEqual(params.symbols, [contract.symbol]);
      assert.equal(params.feed, 'opra');
      return { feed: 'opra', fetchedAt, snapshots: [quote] };
    },
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const result = await strategy.evaluate({ symbols: ['aapl', 'AAPL', 'bad symbol'] });
  assert.deepEqual(requested, ['AAPL']);
  assert.deepEqual(requestedCandleSymbols, ['AAPL']);
  assert.equal(result.mode, 'SHADOW');
  assert.equal(result.assetClass, 'OPTION');
  assert.equal(result.decisions!.strategy, 'CASH_SECURED_SHORT_PUT');
  assert.equal(result.execution.ordersSubmitted, 0);
  assert.equal(result.execution.brokerSideEffects, false);
  assert.equal(result.configDigest!.length, 64);
  assert.equal(result.inputManifest!.schemaVersion, 1);
  assert.equal(result.inputManifest!.assetClass, 'OPTION');
  assert.equal(result.inputManifest!.strategyVersion, 'SERVER_OPTION_SHADOW_V3');
  assert.equal(result.inputManifest!.configDigest, result.configDigest);
  assert.equal(result.inputManifest!.marketDataDigest.length, 64);
  assert.equal(result.inputManifest!.brokerSnapshotDigest.length, 64);
  assert.equal(result.replayInputs!.schemaVersion, 1);
  assert.equal(result.replayInputs!.assetClass, 'OPTION');
  assert.equal((result.replayInputs!.marketData as any).snapshots.length, 1);
  assert.equal((result.replayInputs!.brokerSnapshot as any).account.account_number, undefined);
  assert.equal(result.decisions!.candidateEntries.length, 1, JSON.stringify({ risk: result.risk, entryBlockReasons: result.decisions!.entryBlockReasons, skipped: result.decisions!.skippedByRiskGates }));
  assert.equal((result.decisions!.candidateEntries[0] as any).orderRisk.allowed, true);
  assert.ok((result.decisions!.candidateEntries[0] as any).orderRisk.maxLossPct <= 1);
});

test('option shadow rejects stale or invalid quote snapshots', async () => {
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    getOptionContracts: async () => [contract],
    getOptionSnapshots: async () => ({
      feed: 'opra',
      fetchedAt,
      snapshots: [{ ...quote, quoteStatus: 'STALE', isUsable: false }],
    }),
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const result = await strategy.evaluate({ symbols: ['AAPL'] });
  assert.equal(result.status, 'EVALUATED');
  assert.equal(result.decisions!.candidateEntries.length, 0);
  assert.equal(result.decisions!.rejectedCandidateCount, 1);
});


test('option input manifest changes when normalized strategy configuration changes', async () => {
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    getOptionContracts: async () => [contract],
    getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt, snapshots: [quote] }),
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const baseline = await strategy.evaluate({ symbols: ['AAPL'], targetDelta: 0.12 });
  const changed = await strategy.evaluate({ symbols: ['AAPL'], targetDelta: 0.15 });
  assert.notEqual(baseline.inputManifest!.configDigest, changed.inputManifest!.configDigest);
  assert.equal(baseline.inputManifest!.marketDataDigest, changed.inputManifest!.marketDataDigest);
});


test('OPTION shadow replay reproduces the exact journaled result from its immutable snapshot', async () => {
  const times = [nowMs, nowMs + 500, nowMs + 1_000, nowMs + 2_000, nowMs + 3_000, nowMs + 4_000];
  let clockIndex = 0;
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    getOptionContracts: async () => [contract],
    getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt, snapshots: [quote] }),
    getMarketHealth: async () => null,
    now: () => times[clockIndex++],
  });
  const evaluated = await strategy.evaluate({ symbols: ['AAPL'], targetDelta: 0.12, minDte: 7 });
  assert.equal(evaluated.status, 'EVALUATED');
  const replayInputs = evaluated.replayInputs!;
  const { replayInputs: _replayInputs, ...journalResult } = evaluated;
  const record = {
    startedAt: evaluated.startedAt,
    resultDigest: digestShadowInput(journalResult),
    result: journalResult,
  };
  const replay = await replayOptionShadowRun(record, replayInputs as any);
  assert.equal(replay.matched, true);
  assert.equal(replay.replayResultDigest, record.resultDigest);
  assert.deepEqual(replay.result, journalResult);

  const tamperedSnapshot = structuredClone(replayInputs) as any;
  tamperedSnapshot.marketData.snapshots[0].bidPrice = 1.0;
  const tamperedManifest = createShadowInputManifest({
    assetClass: 'OPTION',
    strategyVersion: tamperedSnapshot.strategyVersion,
    capturedAt: tamperedSnapshot.capturedAt,
    config: tamperedSnapshot.config,
    brokerSnapshot: tamperedSnapshot.brokerSnapshot,
    marketData: tamperedSnapshot.marketData,
    marketHealth: tamperedSnapshot.marketHealth,
  });
  const tamperedJournalResult = {
    ...journalResult,
    configDigest: tamperedManifest.configDigest,
    inputManifest: tamperedManifest,
  };
  const tamperedRecord = {
    ...record,
    result: tamperedJournalResult,
    resultDigest: digestShadowInput(tamperedJournalResult),
  };
  const tamperedReplay = await replayOptionShadowRun(tamperedRecord, tamperedSnapshot);
  assert.equal(tamperedReplay.matched, false);
  assert.notEqual(tamperedReplay.replayResultDigest, tamperedRecord.resultDigest);
});


test('OPTION replay preserves the fallback clock when no eligible contracts are returned', async () => {
  const times = [nowMs, nowMs + 500, nowMs + 1_000, nowMs + 2_000, nowMs + 3_000, nowMs + 4_000, nowMs + 5_000];
  let clockIndex = 0;
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    getOptionContracts: async () => [],
    getOptionSnapshots: async () => {
      throw new Error('Snapshot provider must not be called when there are no contracts.');
    },
    getMarketHealth: async () => null,
    now: () => times[clockIndex++],
  });
  const evaluated = await strategy.evaluate({ symbols: ['AAPL'], targetDelta: 0.12, minDte: 7 });
  assert.equal(evaluated.status, 'EVALUATED');
  const replayInputs = evaluated.replayInputs!;
  assert.equal((replayInputs.marketData as any).evaluationTimes.snapshotFallbackNowMs, times[4]);
  const { replayInputs: _replayInputs, ...journalResult } = evaluated;
  const record = {
    startedAt: evaluated.startedAt,
    resultDigest: digestShadowInput(journalResult),
    result: journalResult,
  };
  const replay = await replayOptionShadowRun(record, replayInputs as any);
  assert.equal(replay.matched, true);
  assert.deepEqual(replay.result, journalResult);
});


test('OPTION shadow proposes risk-reducing profit exits and working-order cancellation without side effects', async () => {
  const position = {
    asset_id: 'option-asset-1',
    symbol: 'AAPL261218P00180000',
    qty: -1,
    side: 'short',
    avg_entry_price: 2.5,
    current_price: 0.5,
    market_value: -50,
    cost_basis: 250,
    unrealized_pl: 200,
    unrealized_plpc: 80,
  };
  const workingOrder = {
    id: 'working-order-1',
    client_order_id: 'working-intent-1',
    symbol: position.symbol,
    asset_class: 'us_option',
    side: 'buy',
    qty: 1,
    filled_qty: 0,
    status: 'new',
  };
  const strategy = createTestStrategy({
    getOverview: async () => overview({ optionPositions: [position], orders: [workingOrder] }),
    getOptionContracts: async () => { throw new Error('No new contract query expected for an open underlying.'); },
    getOptionSnapshots: async () => { throw new Error('No quote query expected when there are no new contracts.'); },
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const result = await strategy.evaluate({
    symbols: ['AAPL'],
    profitTakePercent: 90,
    maxOpenPositions: 2,
    activeMemory: { calibratedProfitTakePct: 75 },
  });
  assert.equal(result.status, 'EVALUATED');
  assert.equal((result as any).portfolio.configuredProfitTakePercent, 90);
  assert.equal((result as any).portfolio.effectiveProfitTakePercent, 75);
  assert.equal((result as any).portfolio.calibratedProfitTakePct, 75);
  assert.equal((result.replayInputs!.config as any).activeMemory.calibratedProfitTakePct, 75);
  assert.equal(result.decisions!.positionsToClose.length, 1);
  assert.equal(result.decisions!.positionsToClose[0].symbol, position.symbol);
  assert.equal(result.decisions!.positionsToClose[0].closeSide, 'buy');
  assert.equal(result.decisions!.positionsToClose[0].reason, 'PROFIT_TARGET');
  assert.deepEqual(result.decisions!.positionsToClose[0].cancelOrderIds, ['working-order-1']);
  assert.equal(result.execution.ordersSubmitted, 0);
  assert.equal(result.execution.brokerSideEffects, false);

  const replayInputs = result.replayInputs!;
  const { replayInputs: _replayInputs, ...journalResult } = result;
  const record = {
    startedAt: result.startedAt,
    resultDigest: digestShadowInput(journalResult),
    result: journalResult,
  };
  const replay = await replayOptionShadowRun(record, replayInputs as any);
  assert.equal(replay.matched, true);
  assert.deepEqual(replay.result, journalResult);
});

test('OPTION shadow applies single-trade risk before proposing a short-put entry', async () => {
  const highRiskContract = {
    ...contract,
    symbol: 'AAPL261218P00090000',
    name: 'AAPL 2026-12-18 90 Put',
    strike_price: 90,
  };
  const highRiskQuote = { ...quote, symbol: highRiskContract.symbol };
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    getOptionContracts: async () => [highRiskContract],
    getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt, snapshots: [highRiskQuote] }),
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const result = await strategy.evaluate({ symbols: ['AAPL'] });
  assert.equal(result.status, 'EVALUATED');
  assert.equal(result.decisions!.candidateEntries.length, 0);
  assert.ok(result.decisions!.skippedByRiskGates.length > 0);
  assert.equal(result.decisions!.skippedByRiskGates[0].gate, 'SINGLE_TRADE_RISK');
  assert.equal(result.execution.ordersSubmitted, 0);
  assert.equal(result.execution.brokerSideEffects, false);
});


test('OPTION shadow rejects invalid timestamps and never fabricates candle dates', async () => {
  const invalidCandles = underlyingCandles.map((bar) => ({ ...bar, timestamp: Number.NaN }));
  let contractCalls = 0;
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    getUnderlyingCandles: async () => invalidCandles as any,
    getOptionContracts: async () => { contractCalls += 1; return [contract]; },
    getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt, snapshots: [quote] }),
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const result = await strategy.evaluate({ symbols: ['AAPL'] });
  assert.equal(result.status, 'EVALUATED');
  assert.equal(contractCalls, 0);
  assert.equal(result.scan.underlyingErrors[0].error, 'NO_VALID_CLOSED_UNDERLYING_CANDLES');
  const saved = (result.replayInputs!.marketData as any).underlyingInputs[0];
  assert.equal(saved.rawCandles.length, invalidCandles.length);
  assert.equal(saved.candles.length, 0);
  assert.ok(saved.rawCandles.every((bar: any) => !Number.isFinite(bar.timestamp)));
});

test('OPTION shadow enforces the TradingWarz strict filter before querying contracts', async () => {
  let contractCalls = 0;
  const weakSetup = {
    pattern: 'NONE',
    patternLabel: 'Standard Action',
    setupGrade: 'B',
    recommendedPutStrike: 95,
    probabilityOfProfitPercent: 85,
  } as ReturnType<typeof analyzeTradingWarzSetup>;
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    analyzeTradingWarzSetup: () => weakSetup,
    analyzeMarketStructuralContext: () => null,
    getOptionContracts: async () => { contractCalls += 1; return [contract]; },
    getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt, snapshots: [quote] }),
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const result = await strategy.evaluate({ symbols: ['AAPL'], tradingWarzStrictFilter: true });
  assert.equal(result.status, 'EVALUATED');
  assert.equal(contractCalls, 0);
  assert.ok(result.decisions!.skippedByStrategyFilters.some((item) => item.gate === 'TRADINGWARZ_STRICT_FILTER'));
});

test('OPTION shadow requires an A+ TradingWarz setup when market health is CAUTIOUS', async () => {
  const weakCandles = underlyingCandles.map((bar) => ({ ...bar }));
  for (const index of [87, 88, 89]) {
    weakCandles[index] = {
      ...weakCandles[index],
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 12_000_000,
    };
  }
  let contractCalls = 0;
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    getUnderlyingCandles: async () => weakCandles,
    getOptionContracts: async () => { contractCalls += 1; return [contract]; },
    getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt, snapshots: [quote] }),
    getMarketHealth: async () => ({ current: { safetyStatus: 'CAUTIOUS', allowNewEntries: true } }) as any,
    now: () => nowMs,
  });
  const result = await strategy.evaluate({ symbols: ['AAPL'] });
  assert.equal(result.status, 'EVALUATED');
  assert.equal(contractCalls, 0);
  assert.ok(result.decisions!.skippedByStrategyFilters.some((item) => item.gate === 'CAUTIOUS_REQUIRES_A_PLUS'));
});


test('OPTION shadow applies the learned Active Memory delta ceiling and replays the exact policy', async () => {
  const strategy = createTestStrategy({
    getOverview: async () => overview(),
    getOptionContracts: async () => [contract],
    getOptionSnapshots: async () => ({ feed: 'opra', fetchedAt, snapshots: [quote] }),
    getMarketHealth: async () => null,
    now: () => nowMs,
  });
  const evaluated = await strategy.evaluate({
    symbols: ['AAPL'],
    targetDelta: 0.14,
    profitTakePercent: 90,
    activeMemory: {
      calibratedMaxDelta: 0.10,
      calibratedProfitTakePct: 75,
      learningIterations: 8,
      lastUpdated: '2026-11-28T11:00:00.000Z',
    },
  });
  assert.equal(evaluated.status, 'EVALUATED');
  assert.equal(evaluated.decisions!.candidateEntries.length, 1);
  assert.equal(evaluated.decisions!.candidateEntries[0].targetDelta, 0.10);
  assert.equal((evaluated as any).portfolio.configuredTargetDelta, 0.14);
  assert.equal((evaluated as any).portfolio.effectiveTargetDelta, 0.10);
  assert.equal((evaluated as any).portfolio.calibratedMaxDelta, 0.10);
  assert.equal((evaluated as any).portfolio.configuredProfitTakePercent, 90);
  assert.equal((evaluated as any).portfolio.effectiveProfitTakePercent, 75);
  assert.equal((evaluated as any).portfolio.calibratedProfitTakePct, 75);
  assert.equal(evaluated.inputManifest!.configDigest, evaluated.configDigest);
  assert.equal((evaluated.replayInputs!.config as any).targetDelta, 0.14);
  assert.equal((evaluated.replayInputs!.config as any).effectiveTargetDelta, 0.10);
  assert.equal((evaluated.replayInputs!.config as any).activeMemory.calibratedMaxDelta, 0.10);
  assert.equal((evaluated.replayInputs!.config as any).activeMemory.calibratedProfitTakePct, 75);

  const replayInputs = evaluated.replayInputs!;
  const { replayInputs: _replayInputs, ...journalResult } = evaluated;
  const record = {
    startedAt: evaluated.startedAt,
    resultDigest: digestShadowInput(journalResult),
    result: journalResult,
  };
  const replay = await replayOptionShadowRun(record, replayInputs as any);
  assert.equal(replay.matched, true);
  assert.deepEqual(replay.result, journalResult);
});
