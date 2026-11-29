import test from 'node:test';
import assert from 'node:assert/strict';
import { runBacktest } from './backtestEngine.ts';
import { runRollingWalkForwardOptimization, runWalkForwardOptimization } from './walkForwardOptimizer.ts';
import type { BacktestConfig } from './backtestEngine.ts';
import type { Candle } from './trullasStrategy.ts';

function createCandles(count: number): Candle[] {
  const baseTime = Date.UTC(2025, 0, 2, 14, 30, 0);
  return Array.from({ length: count }, (_, index) => {
    const close = 100 + index * 0.035 + Math.sin(index * Math.PI / 5) * 2.8;
    const timestamp = baseTime + index * 86_400_000;
    return {
      timestamp,
      dateStr: new Date(timestamp).toISOString().slice(0, 10),
      open: Number((close - 0.15).toFixed(2)),
      high: Number((close + 0.9).toFixed(2)),
      low: Number((close - 0.9).toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 1_000_000 + (index % 7) * 10_000,
    };
  });
}

const baseConfig: BacktestConfig = {
  symbol: 'SPY',
  timeframe: '1d',
  range: '1y',
  initialBalance: 10_000,
  riskPerTradePct: 1,
  targetMode: 'tranches',
  minQualityScore: 55,
  strategyMode: 'ttm_squeeze_stack',
};

test('backtest evaluationStartIndex preserves warm-up history but suppresses all earlier entries', () => {
  const candles = createCandles(120);
  const result = runBacktest(candles, {
    ...baseConfig,
    evaluationStartIndex: candles.length,
  });
  assert.equal(result.trades.length, 0);
  assert.equal(result.config.evaluationStartIndex, candles.length);
});

test('walk-forward validates chronological windows, warm-up and a full 45-bar embargo', () => {
  const candles = createCandles(240);
  const candidates = [
    { id: 'ttm', parameters: { strategyMode: 'ttm_squeeze_stack' as const } },
    { id: 'ema', parameters: { strategyMode: 'stacked_ema_pullback' as const } },
  ];
  assert.throws(() => runWalkForwardOptimization({
    candles,
    baseConfig,
    candidates,
    fold: {
      train: { startIndex: 50, endIndex: 90 },
      validation: { startIndex: 135, endIndex: 160 },
      outOfSample: { startIndex: 206, endIndex: 239 },
      embargoBars: 45,
    },
  }), /embargo/);

  assert.throws(() => runWalkForwardOptimization({
    candles,
    baseConfig,
    candidates,
    fold: {
      train: { startIndex: 49, endIndex: 90 },
      validation: { startIndex: 136, endIndex: 160 },
      outOfSample: { startIndex: 206, endIndex: 239 },
      embargoBars: 45,
    },
  }), /warm-up/);

  assert.throws(() => runWalkForwardOptimization({
    candles,
    baseConfig,
    candidates,
    fold: {
      train: { startIndex: 50, endIndex: 90 },
      validation: { startIndex: 136, endIndex: 160 },
      outOfSample: { startIndex: 206, endIndex: 239 },
      embargoBars: 44,
    },
  }), /at least 45 bars/);
});

test('walk-forward selects using training and validation only, then evaluates one frozen candidate on OOS', () => {
  const candles = createCandles(240);
  const report = runWalkForwardOptimization({
    candles,
    baseConfig,
    candidates: [
      { id: 'ttm', parameters: { strategyMode: 'ttm_squeeze_stack', minQualityScore: 55 } },
      { id: 'ema', parameters: { strategyMode: 'stacked_ema_pullback', minQualityScore: 60 } },
    ],
    fold: {
      train: { startIndex: 50, endIndex: 90 },
      validation: { startIndex: 136, endIndex: 160 },
      outOfSample: { startIndex: 206, endIndex: 239 },
      embargoBars: 45,
    },
    options: {
      warmupBars: 50,
      minimumClosedTrades: 0,
      validationShortlistSize: 2,
      minimumOutOfSampleTrades: 999,
    },
  });

  assert.equal(report.method, 'SINGLE_FOLD_TRAIN_VALIDATION_FROZEN_OOS');
  assert.equal(report.status, 'SELECTED');
  assert.equal(report.controls.outOfSampleUsedForSelection, false);
  assert.equal(report.trainingEvaluations.length, 2);
  assert.equal(report.validationEvaluations.length, 2);
  assert.ok(report.selectedCandidateId);
  assert.ok(report.validationEvaluations.some(
    evaluation => evaluation.candidateId === report.selectedCandidateId,
  ));
  assert.equal(report.outOfSample.status, 'EVALUATED');
  assert.equal(report.outOfSample.candidateId, report.selectedCandidateId);
  assert.equal(report.outOfSample.sufficientlySampled, false);
  assert.equal(report.outOfSample.summary?.rankingScore, null);
  assert.equal(report.outOfSample.summary?.eligibleForSelection, false);
  assert.equal(report.controls.warmupBars, 50);
  assert.equal(report.windows.embargoBars, 45);
});


test('rolling walk-forward aggregates disjoint OOS folds without feeding OOS scores back into selection', () => {
  const candles = createCandles(400);
  const candidates = [
    { id: 'ttm', parameters: { strategyMode: 'ttm_squeeze_stack' as const } },
    { id: 'ema', parameters: { strategyMode: 'stacked_ema_pullback' as const } },
  ];
  const folds = [
    {
      train: { startIndex: 50, endIndex: 90 },
      validation: { startIndex: 136, endIndex: 160 },
      outOfSample: { startIndex: 206, endIndex: 230 },
      embargoBars: 45,
    },
    {
      train: { startIndex: 231, endIndex: 260 },
      validation: { startIndex: 306, endIndex: 330 },
      outOfSample: { startIndex: 376, endIndex: 399 },
      embargoBars: 45,
    },
  ];

  const report = runRollingWalkForwardOptimization({
    candles,
    baseConfig,
    candidates,
    folds,
    options: {
      warmupBars: 50,
      minimumClosedTrades: 0,
      validationShortlistSize: 2,
      minimumOutOfSampleTrades: 999,
    },
  });

  assert.equal(report.method, 'ROLLING_MULTI_FOLD_FROZEN_OOS');
  assert.equal(report.status, 'COMPLETE');
  assert.equal(report.foldCount, 2);
  assert.equal(report.controls.foldsChronological, true);
  assert.equal(report.controls.outOfSampleWindowsDisjoint, true);
  assert.equal(report.controls.outOfSampleUsedForSelection, false);
  assert.deepEqual(report.folds.map(fold => fold.foldIndex), [1, 2]);
  assert.ok(report.folds.every(fold => fold.report.status === 'SELECTED'));
  assert.ok(report.folds.every(fold => fold.report.outOfSample.status === 'EVALUATED'));
  assert.ok(report.folds.every(fold => fold.report.outOfSample.candidateId === fold.report.selectedCandidateId));
  assert.ok(report.folds.every(fold => fold.report.outOfSample.summary?.rankingScore === null));
  assert.equal(report.outOfSampleAggregate.evaluatedFoldCount, 2);
  assert.equal(report.outOfSampleAggregate.sufficientlySampledFoldCount, 0);
  assert.equal(report.outOfSampleAggregate.allEvaluatedFoldsSufficientlySampled, false);
  assert.equal(
    report.outOfSampleAggregate.sumOfOosNetPnlPctOfFixedInitialBalance,
    Number((report.outOfSampleAggregate.netPnl / baseConfig.initialBalance * 100).toFixed(4)),
  );
  assert.equal(report.outOfSampleAggregate.selectedCandidates.length, 2);
});

test('rolling walk-forward rejects a later training window that overlaps a previous OOS period', () => {
  const candles = createCandles(400);
  const first = {
    train: { startIndex: 50, endIndex: 90 },
    validation: { startIndex: 136, endIndex: 160 },
    outOfSample: { startIndex: 206, endIndex: 230 },
    embargoBars: 45,
  };
  const overlappingSecond = {
    train: { startIndex: 230, endIndex: 260 },
    validation: { startIndex: 306, endIndex: 330 },
    outOfSample: { startIndex: 376, endIndex: 399 },
    embargoBars: 45,
  };
  assert.throws(() => runRollingWalkForwardOptimization({
    candles,
    baseConfig,
    candidates: [{ id: 'ttm', parameters: { strategyMode: 'ttm_squeeze_stack' } }],
    folds: [first, overlappingSecond],
    options: { minimumClosedTrades: 0 },
  }), /chronological with disjoint OOS windows/);
});


test('walk-forward refuses duplicate candidate IDs and returns no OOS run when validation cannot select', () => {
  const candles = createCandles(240);
  const fold = {
    train: { startIndex: 50, endIndex: 90 },
    validation: { startIndex: 136, endIndex: 160 },
    outOfSample: { startIndex: 206, endIndex: 239 },
    embargoBars: 45,
  };
  assert.throws(() => runWalkForwardOptimization({
    candles,
    baseConfig,
    candidates: [
      { id: 'same', parameters: {} },
      { id: 'same', parameters: {} },
    ],
    fold,
    options: { minimumClosedTrades: 0 },
  }), /unique/);

  const report = runWalkForwardOptimization({
    candles,
    baseConfig,
    candidates: [{ id: 'ttm', parameters: { strategyMode: 'ttm_squeeze_stack' } }],
    fold,
    options: { minimumClosedTrades: 1_000 },
  });
  assert.equal(report.status, 'NO_ELIGIBLE_CANDIDATE');
  assert.equal(report.selectedCandidateId, null);
  assert.equal(report.validationEvaluations.length, 0);
  assert.equal(report.outOfSample.status, 'NOT_EVALUATED');
  assert.equal(report.outOfSample.summary, null);
});


test('walk-forward rejects candidate overrides to capital, risk and execution-cost assumptions', () => {
  const candles = createCandles(240);
  const fold = {
    train: { startIndex: 50, endIndex: 90 },
    validation: { startIndex: 136, endIndex: 160 },
    outOfSample: { startIndex: 206, endIndex: 239 },
    embargoBars: 45,
  };
  assert.throws(() => runWalkForwardOptimization({
    candles,
    baseConfig,
    candidates: [{
      id: 'risk-override',
      parameters: { riskPerTradePct: 25 } as any,
    }],
    fold,
    options: { minimumClosedTrades: 0 },
  }), /non-optimizable/);
});

test('walk-forward rejects non-integer or out-of-range evaluation controls', () => {
  const candles = createCandles(240);
  const fold = {
    train: { startIndex: 50, endIndex: 90 },
    validation: { startIndex: 136, endIndex: 160 },
    outOfSample: { startIndex: 206, endIndex: 239 },
    embargoBars: 45,
  };
  const candidates = [{ id: 'ttm', parameters: {} }];
  assert.throws(() => runWalkForwardOptimization({
    candles, baseConfig, candidates, fold,
    options: { warmupBars: Number.NaN },
  }), /warmupBars must be an integer/);
  assert.throws(() => runWalkForwardOptimization({
    candles, baseConfig, candidates, fold,
    options: { minimumClosedTrades: -1 },
  }), /minimumClosedTrades must be an integer/);
  assert.throws(() => runWalkForwardOptimization({
    candles, baseConfig, candidates, fold,
    options: { validationShortlistSize: 0 },
  }), /validationShortlistSize must be an integer/);
});
