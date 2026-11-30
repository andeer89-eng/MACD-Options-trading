import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHikyuuBars, buildWalkForwardFolds, validateHikyuuEnvelope, calculateResearchMetrics,
} from './hikyuuStockResearch.ts';

const bars = Array.from({ length: 400 }, (_, i) => ({
  timestampMs: 1_700_000_000_000 + i * 86_400_000,
  open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1000 + i,
}));

test('normalizes valid chronological OHLCV bars and rejects malformed data', () => {
  assert.equal(normalizeHikyuuBars(bars).length, 400);
  assert.throws(() => normalizeHikyuuBars([bars[0], bars[0]]), /NON_MONOTONIC/);
  assert.throws(() => normalizeHikyuuBars([bars[0], { ...bars[1], high: 1 }]), /INVALID/);
});

test('walk-forward folds are chronological, disjoint, and never train on the test window', () => {
  const folds = buildWalkForwardFolds({ barCount: 400, trainBars: 252, testBars: 63 });
  assert.deepEqual(folds[0], { trainStart: 0, trainEndExclusive: 252, testStart: 252, testEndExclusive: 315 });
  for (const fold of folds) {
    assert.ok(fold.trainEndExclusive <= fold.testStart);
    assert.ok(fold.testEndExclusive <= 400);
  }
  assert.throws(() => buildWalkForwardFolds({ barCount: 100, trainBars: 252, testBars: 63 }));
});

test('rejects Hikyuu signals with dataset mismatch, future timestamps, or foreign symbols', () => {
  const envelope = {
    schemaVersion: 1 as const, engine: 'HIKYUU' as const, engineVersion: '3.x',
    datasetDigest: 'abc', generatedAtMs: 10,
    signals: [{ symbol: 'SPY', timeframe: '1d', timestampMs: 9, direction: 'LONG' as const, strategy: 'MACD', parameters: { fast: 12 } }],
  };
  assert.equal(validateHikyuuEnvelope(envelope, { symbol: 'SPY', timeframe: '1d', datasetDigest: 'abc', asOfMs: 10 }).signals.length, 1);
  assert.throws(() => validateHikyuuEnvelope({ ...envelope, datasetDigest: 'tampered' }, { symbol: 'SPY', timeframe: '1d', datasetDigest: 'abc', asOfMs: 10 }), /INVALID_RESEARCH/);
  assert.throws(() => validateHikyuuEnvelope({ ...envelope, signals: [{ ...envelope.signals[0], timestampMs: 11 }] }, { symbol: 'SPY', timeframe: '1d', datasetDigest: 'abc', asOfMs: 10 }), /LOOKAHEAD/);
  assert.throws(() => validateHikyuuEnvelope({ ...envelope, signals: [{ ...envelope.signals[0], symbol: 'QQQ' }] }, { symbol: 'SPY', timeframe: '1d', datasetDigest: 'abc', asOfMs: 10 }), /LOOKAHEAD/);
});

test('calculates out-of-sample equity metrics with peak-to-trough drawdown', () => {
  const metrics = calculateResearchMetrics([100, 110, 99, 108.9]);
  assert.equal(metrics.observations, 3);
  assert.equal(metrics.maxDrawdownPct, 10);
  assert.ok(Number.isFinite(metrics.sharpe));
  assert.ok(Math.abs(metrics.totalReturnPct - 8.9) < 1e-9);
});
