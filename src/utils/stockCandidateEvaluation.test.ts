import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateStockCandidatePointInTime,
  reconstructHistoricalMacroRegime,
} from './stockCandidateEvaluation.ts';
import { evaluateBacktestCandidateAtBar } from './backtestEngine.ts';
import { evaluateShadowStockSymbol } from '../../server/services/stockBotShadowStrategy.ts';
import type { Candle } from './trullasStrategy.ts';

function buildSeries(count = 90, basePrice = 150, crashAfterIdx?: number): Candle[] {
  const start = Date.parse('2026-06-01T00:00:00.000Z');
  return Array.from({ length: count }, (_, idx) => {
    const ts = start + idx * 86_400_000;
    const wave = Math.sin(idx * 0.28) * 3.5;
    let close = basePrice + idx * 0.25 + wave;
    if (crashAfterIdx !== undefined && idx >= crashAfterIdx) {
      close = close * 0.78 - (idx - crashAfterIdx) * 2.5;
    }
    close = Number(Math.max(5, close).toFixed(2));
    return {
      timestamp: ts,
      dateStr: new Date(ts).toISOString().slice(0, 10),
      open: Number((close - 0.6).toFixed(2)),
      high: Number((close + 1.4).toFixed(2)),
      low: Number((close - 1.3).toFixed(2)),
      close,
      volume: 10_000_000 + idx * 25_000,
    };
  });
}

test('Backtest ↔ Shadow Parity Gate: Backtest and Shadow produce bit-for-bit identical evaluation on the same historical bar', () => {
  const candles = buildSeries(95);
  const targetIdx = 74;
  const prefix = candles.slice(0, targetIdx + 1);
  const asOfTs = prefix[prefix.length - 1].timestamp;

  const backtestEval = evaluateBacktestCandidateAtBar({
    symbol: 'AAPL',
    sector: 'Technology',
    candles,
    barIndex: targetIdx,
  });

  const shadowEval = evaluateShadowStockSymbol({
    symbol: 'AAPL',
    sector: 'Technology',
    candles: prefix,
    fetchedAtMs: asOfTs,
  });

  assert.equal(shadowEval.confluenceProfile.direction, backtestEval.direction);
  assert.equal(shadowEval.confluenceProfile.overallScore, backtestEval.confluenceScore);
  assert.equal(shadowEval.confluenceProfile.overallGrade, backtestEval.confluenceGrade);
  assert.equal(shadowEval.confluenceProfile.ml4tScore, backtestEval.ml4tProfile?.ml4tScore ?? null);
  assert.equal(shadowEval.confluenceProfile.ml4tAlignedCount, backtestEval.ml4tProfile?.alignedCount ?? null);
  assert.equal(shadowEval.confluenceProfile.ml4tEdgeDeltaPts, backtestEval.ml4tProfile?.edgeDeltaPts ?? null);
  assert.equal(shadowEval.confluenceProfile.evaluatedBarDate, backtestEval.ml4tProfile?.evaluatedBarDate ?? null);
  assert.deepEqual(shadowEval.marketItem.setups, backtestEval.activeSetups);
  assert.deepEqual(shadowEval.evaluation.acceptanceReasons, backtestEval.acceptanceReasons);
  assert.deepEqual(shadowEval.evaluation.rejectionReasons, backtestEval.rejectionReasons);
});

test('Anti-lookahead: appending future equity crashes or VIX spikes after T never changes point-in-time evaluation at T', () => {
  const fullStock = buildSeries(95, 180, 75);
  const spySeries = buildSeries(95, 500, 75);
  const vixSeries: Candle[] = spySeries.map((c, idx) => ({
    ...c,
    open: idx >= 75 ? 42 : 16,
    high: idx >= 75 ? 45 : 17,
    low: idx >= 75 ? 38 : 15,
    close: idx >= 75 ? 43 : 16,
  }));

  const barT = fullStock[74].timestamp;
  const prefixOnly = fullStock.slice(0, 75);

  const evalAtTWithPrefix = evaluateStockCandidatePointInTime({
    symbol: 'NVDA',
    sector: 'Technology',
    candles: prefixOnly,
    asOfTimestamp: barT,
    macroInputs: {
      spyCandles: spySeries.slice(0, 75),
      vixCandles: vixSeries.slice(0, 75),
    },
  });

  const evalAtTWithFullSeries = evaluateStockCandidatePointInTime({
    symbol: 'NVDA',
    sector: 'Technology',
    candles: fullStock,
    asOfTimestamp: barT,
    macroInputs: {
      spyCandles: spySeries,
      vixCandles: vixSeries,
    },
  });

  assert.equal(evalAtTWithFullSeries.macroRegime?.safetyStatus, 'SAFE_RISK_ON');
  assert.equal(evalAtTWithFullSeries.macroRegime?.allowNewEntries, true);
  assert.deepEqual(evalAtTWithFullSeries, evalAtTWithPrefix);

  // Only AFTER the crash bars exist at T+5 does historical macro regime enter CRASH_DEFENSE
  const crashRegimeAfterT = reconstructHistoricalMacroRegime(
    { spyCandles: spySeries, vixCandles: vixSeries },
    fullStock[80].timestamp,
  );
  assert.equal(crashRegimeAfterT?.safetyStatus, 'CRASH_DEFENSE');
  assert.equal(crashRegimeAfterT?.allowNewEntries, false);
});

test('Point-in-time evaluator rejects explicit future macro regime look-ahead', () => {
  const candles = buildSeries(60);
  const barTs = candles[59].timestamp;
  assert.throws(
    () =>
      evaluateStockCandidatePointInTime({
        symbol: 'MSFT',
        sector: 'Technology',
        candles,
        asOfTimestamp: barTs,
        precomputedMacroRegime: {
          asOfTimestamp: barTs + 86_400_000,
          asOfDate: '2026-12-31',
          source: 'HISTORICAL_OHLCV_POINT_IN_TIME',
          safetyStatus: 'SAFE_RISK_ON',
          allowNewEntries: true,
          sizeMultiplier: 1,
          spyClose: 500,
          spySma50: 490,
          spyReturn20dPct: 2,
          vixClose: 15,
          creditSpread20Pct: 1,
          reasons: ['future'],
        },
      }),
    /LOOKAHEAD_MACRO_VIOLATION/,
  );
});
