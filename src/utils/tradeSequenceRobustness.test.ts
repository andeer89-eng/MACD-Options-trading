import test from 'node:test';
import assert from 'node:assert/strict';
import { runBacktestTradeSequenceRobustness, runTradeSequenceRobustness } from './tradeSequenceRobustness.ts';
import type { BacktestResult } from './backtestEngine.ts';

const sampleTradePnls = Array.from({ length: 60 }, (_, index) => {
  if (index % 10 === 0) return -180;
  if (index % 4 === 0) return -65;
  return 95 + (index % 5) * 12;
});

test('trade-sequence robustness is reproducible for a fixed seed and input', () => {
  const input = {
    closedTradeNetPnls: sampleTradePnls,
    initialBalance: 25_000,
    options: {
      iterations: 500,
      randomSeed: 42,
      blockLength: 4,
      minimumTradesForSufficiency: 30,
      equityThresholdPct: 50,
    },
  };
  const first = runTradeSequenceRobustness(input);
  const second = runTradeSequenceRobustness(input);

  assert.deepEqual(first, second);
  assert.equal(first.sample.closedTradeCount, 60);
  assert.equal(first.sample.sufficientlySampled, true);
  assert.equal(first.sample.randomSeed, 42);
  assert.equal(first.tradeBootstrap.iterations, 500);
  assert.equal(first.blockBootstrap.iterations, 500);
  assert.equal(first.sequencePermutation.iterations, 500);
});

test('IID and block bootstrap report terminal P&L distributions while permutations preserve total P&L', () => {
  const report = runTradeSequenceRobustness({
    closedTradeNetPnls: sampleTradePnls,
    initialBalance: 25_000,
    options: { iterations: 250, randomSeed: 7, blockLength: 5 },
  });
  const historicalNetPnl = sampleTradePnls.reduce((sum, value) => sum + value, 0);

  assert.equal(report.tradeBootstrap.q05NetPnl <= report.tradeBootstrap.medianNetPnl, true);
  assert.equal(report.tradeBootstrap.medianNetPnl <= report.tradeBootstrap.q95NetPnl, true);
  assert.equal(report.blockBootstrap.q05NetPnl <= report.blockBootstrap.medianNetPnl, true);
  assert.equal(report.blockBootstrap.medianNetPnl <= report.blockBootstrap.q95NetPnl, true);
  assert.equal(report.sequencePermutation.terminalNetPnl, Number(historicalNetPnl.toFixed(2)));
  assert.equal(report.sequencePermutation.iterations, 250);
  assert.ok(report.sequencePermutation.medianMaxDrawdownPct >= 0);
  assert.ok(report.sequencePermutation.q95MaxDrawdownPct >= report.sequencePermutation.medianMaxDrawdownPct);
  for (const probability of [
    report.tradeBootstrap.probabilityOfLoss,
    report.tradeBootstrap.probabilityEquityFallsBelowThreshold,
    report.blockBootstrap.probabilityOfLoss,
    report.blockBootstrap.probabilityEquityFallsBelowThreshold,
    report.sequencePermutation.probabilityEquityFallsBelowThreshold,
  ]) {
    assert.ok(probability >= 0 && probability <= 1);
  }
});

test('sample-size gate is explicit and does not silently suppress diagnostics', () => {
  const report = runTradeSequenceRobustness({
    closedTradeNetPnls: [20, -10, 15, -5, 25, -12, 9, -3, 10, -2],
    initialBalance: 5_000,
    options: { iterations: 100, randomSeed: 11 },
  });
  assert.equal(report.sample.closedTradeCount, 10);
  assert.equal(report.sample.minimumTradesForSufficiency, 30);
  assert.equal(report.sample.sufficientlySampled, false);
  assert.equal(report.tradeBootstrap.iterations, 100);
});

test('sequence permutation isolates order risk while preserving the original trade set', () => {
  const tradePnls = [
    ...Array.from({ length: 20 }, () => -100),
    ...Array.from({ length: 20 }, () => 150),
  ];
  const report = runTradeSequenceRobustness({
    closedTradeNetPnls: tradePnls,
    initialBalance: 10_000,
    options: { iterations: 500, randomSeed: 99, blockLength: 4 },
  });
  assert.equal(report.sequencePermutation.terminalNetPnl, 1_000);
  assert.ok(report.sequencePermutation.q95MaxDrawdownPct >=
    report.sequencePermutation.medianMaxDrawdownPct);
});

test('zero seed remains deterministic and arithmetic overflow is rejected', () => {
  const input = {
    closedTradeNetPnls: [25, -10, 30, -5],
    initialBalance: 1_000,
    options: { iterations: 100, randomSeed: 0 },
  };
  assert.deepEqual(runTradeSequenceRobustness(input), runTradeSequenceRobustness(input));
  assert.equal(runTradeSequenceRobustness(input).sample.randomSeed, 0);

  assert.throws(() => runTradeSequenceRobustness({
    closedTradeNetPnls: [1e308, 1e308],
    initialBalance: 1_000,
    options: { iterations: 100 },
  }), /finite arithmetic bounds/);
});

test('trade-sequence robustness rejects malformed data and excessive computation settings', () => {
  assert.throws(() => runTradeSequenceRobustness({
    closedTradeNetPnls: [],
    initialBalance: 10_000,
  }), /between 1 and/);
  assert.throws(() => runTradeSequenceRobustness({
    closedTradeNetPnls: [10, Number.NaN],
    initialBalance: 10_000,
  }), /non-finite/);
  assert.throws(() => runTradeSequenceRobustness({
    closedTradeNetPnls: [10],
    initialBalance: 0,
  }), /positive finite/);
  assert.throws(() => runTradeSequenceRobustness({
    closedTradeNetPnls: [10],
    initialBalance: 10_000,
    options: { iterations: 99 },
  }), /iterations must be an integer/);
  assert.throws(() => runTradeSequenceRobustness({
    closedTradeNetPnls: [10, 20],
    initialBalance: 10_000,
    options: { blockLength: 3 },
  }), /blockLength must be an integer/);
  assert.throws(() => runTradeSequenceRobustness({
    closedTradeNetPnls: [10],
    initialBalance: 10_000,
    options: { equityThresholdPct: 101 },
  }), /equityThresholdPct must be between/);
  assert.throws(() => runTradeSequenceRobustness({
    closedTradeNetPnls: Array.from({ length: 5_000 }, () => 1),
    initialBalance: 10_000,
    options: { iterations: 10_000 },
  }), /computation limit/);
});
test('backtest adapter excludes open end-of-window positions and uses the backtest starting balance', () => {
  const mockBacktest = {
    config: { initialBalance: 12_500 },
    trades: [
      { status: 'win', netPnl: 125 },
      { status: 'loss', netPnl: -50 },
      { status: 'open', netPnl: 900 },
    ],
  } as unknown as Pick<BacktestResult, 'config' | 'trades'>;

  const report = runBacktestTradeSequenceRobustness({
    backtestResult: mockBacktest,
    options: { iterations: 100, randomSeed: 12 },
  });

  assert.equal(report.sample.initialBalance, 12_500);
  assert.equal(report.sample.closedTradeCount, 2);
  assert.equal(report.sample.totalHistoricalNetPnl, 75);
});
