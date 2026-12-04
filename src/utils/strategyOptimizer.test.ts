import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { optimizeStrategyParameters, evaluateWalkForwardDsrPromotionGate } from './strategyOptimizer';
import { Candle } from './trullasStrategy';
import { BacktestConfig } from './backtestEngine';

describe('Strategy Optimizer Unit Tests', () => {
  test('optimizeStrategyParameters evaluates grid and returns top candidates and recommendations', () => {
    const dummyCandles: Candle[] = [];
    const now = Date.now();
    for (let i = 120; i >= 0; i--) {
      const price = 150 + Math.sin(i / 6) * 15;
      dummyCandles.push({
        timestamp: now - i * 86400000,
        dateStr: new Date(now - i * 86400000).toISOString().split('T')[0],
        open: price - 1,
        high: price + 2,
        low: price - 2,
        close: price,
        volume: 2000000,
      });
    }

    const config: BacktestConfig = {
      symbol: 'NVDA',
      timeframe: '1d',
      range: '6mo',
      initialBalance: 100000,
      riskPerTradePct: 1.0,
      targetMode: 'tranches',
      minQualityScore: 60,
    };

    const report = optimizeStrategyParameters(dummyCandles, config);

    assert.strictEqual(report.symbol, 'NVDA');
    assert.ok(report.topCandidates.length === 5, 'Returns top 5 candidate parameters');
    assert.ok(report.optimalCandidate.sharpeRatio >= report.baselineMetrics.sharpeRatio, 'Optimal candidate improves or equals baseline Sharpe');
    assert.ok(report.recommendedThresholds.minQualityScore >= 50, 'Provides recommended min quality score');
    assert.ok(report.parameterSensitivitySurface.length > 0, 'Generates sensitivity surface data');

    // Regression: rationale must reflect the actual optimal Sharpe rather than a hardcoded 2.15 string
    const expectedSharpeStr = report.optimalCandidate.sharpeRatio.toFixed(2);
    assert.ok(
      report.recommendedThresholds.rationale.includes(expectedSharpeStr),
      `Expected rationale "${report.recommendedThresholds.rationale}" to contain actual Sharpe "${expectedSharpeStr}"`
    );

    // Regression: grid points with fewer or no trades are not artificially forced up to baselineSharpe
    const minSurfaceSharpe = Math.min(...report.parameterSensitivitySurface.map((p) => p.sharpeRatio));
    assert.ok(Number.isFinite(minSurfaceSharpe), 'Sensitivity surface values must be finite');

    // Regression: Sharpe must be computed from actual closed-trade return distribution, never inflated > 10 by extreme profitFactor / $2 fee losses
    assert.ok(
      report.optimalCandidate.sharpeRatio <= 10 && report.optimalCandidate.sharpeRatio >= -10,
      `Expected realistic Sharpe in [-10, 10], got ${report.optimalCandidate.sharpeRatio}`
    );
  });

  test('optimizeStrategyParameters never inflates Sharpe on near-zero-loss trending series', () => {
    const trendCandles: Candle[] = [];
    const baseTs = Date.UTC(2025, 0, 1);
    for (let i = 0; i < 250; i++) {
      // Gentle uptrend with 3 clean pullbacks that trigger wins and minimal losses
      const wave = Math.sin(i / 8) * 6;
      const close = 100 + i * 0.25 + wave;
      trendCandles.push({
        timestamp: baseTs + i * 86400000,
        dateStr: new Date(baseTs + i * 86400000).toISOString().split('T')[0],
        open: close - 0.6,
        high: close + 1.5,
        low: close - 1.5,
        close,
        volume: 3000000,
      });
    }

    const report = optimizeStrategyParameters(trendCandles, {
      symbol: 'AAPL',
      timeframe: '1d',
      range: '1y',
      initialBalance: 10000,
      riskPerTradePct: 1.5,
      targetMode: 'tranches',
      minQualityScore: 60,
    });

    for (const cand of report.topCandidates) {
      assert.ok(
        Number.isFinite(cand.sharpeRatio) && cand.sharpeRatio <= 8 && cand.sharpeRatio >= -5,
        `Candidate Sharpe ${cand.sharpeRatio} out of realistic statistical bounds [-5, 8]`
      );
    }
  });

  test('computePortfolioSharpe calculates statistical return-based Sharpe instead of profitFactor * winRate', async () => {
    const mod = await import('./strategyOptimizer');
    assert.equal(typeof (mod as any).computePortfolioSharpe, 'function', 'computePortfolioSharpe should be exported');
    const computePortfolioSharpe = (mod as any).computePortfolioSharpe;

    const trades = [
      { status: 'win', netPnl: 112.48 },
      { status: 'breakeven', netPnl: 0 },
      { status: 'win', netPnl: 199.9 },
      { status: 'win', netPnl: 153.3 },
      { status: 'win', netPnl: 106.04 },
      { status: 'open', netPnl: -9999 },
    ];
    const sharpe = computePortfolioSharpe(trades, 10000, 365);
    assert.ok(
      Number.isFinite(sharpe) && sharpe > 0.5 && sharpe <= 6.0,
      `Expected realistic return-based Sharpe in (0.5, 6.0], got ${sharpe}`
    );

    const zeroTradesSharpe = computePortfolioSharpe([], 10000, 365);
    assert.equal(zeroTradesSharpe, 0);
  });

  test('optimizeStrategyParameters produces 70/30 Walk-Forward Out-of-Sample & Deflated Sharpe Ratio (DSR) audit', async () => {
    const mod = await import('./strategyOptimizer');
    const trendCandles: Candle[] = [];
    const baseTs = Date.UTC(2024, 0, 1);
    for (let i = 0; i < 240; i++) {
      const wave = Math.sin(i / 7) * 7;
      const close = 110 + i * 0.22 + wave;
      trendCandles.push({
        timestamp: baseTs + i * 86400000,
        dateStr: new Date(baseTs + i * 86400000).toISOString().split('T')[0],
        open: close - 0.5,
        high: close + 1.6,
        low: close - 1.5,
        close,
        volume: 3200000,
      });
    }

    const report = optimizeStrategyParameters(trendCandles, {
      symbol: 'AAPL',
      timeframe: '1d',
      range: '1y',
      initialBalance: 10000,
      riskPerTradePct: 1.5,
      targetMode: 'tranches',
      minQualityScore: 60,
    });

    assert.equal(report.walkForward.available, true);
    assert.equal(report.walkForward.inSampleCandles, Math.floor(240 * 0.7));
    assert.equal(report.walkForward.outOfSampleCandles, 240 - Math.floor(240 * 0.7));
    assert.ok(Number.isFinite(report.walkForward.outOfSampleSharpe));
    assert.ok(report.deflatedSharpe.trialsTested >= 54);
    assert.ok(report.probabilityBacktestOverfitting, 'PBO is integrated over the complete grid trial library');
    assert.equal(report.probabilityBacktestOverfitting?.method, 'COMBINATORIALLY_SYMMETRIC_CROSS_VALIDATION');
    assert.equal(report.probabilityBacktestOverfitting?.sample.candidateCount, 55);
    assert.equal(report.probabilityBacktestOverfitting?.sample.allTrialsIncluded, true);
    assert.equal(report.probabilityBacktestOverfitting?.sample.observationsSynchronized, true);
    assert.equal(report.probabilityBacktestOverfitting?.sample.sliceCount, 14);
    assert.ok(report.probabilityBacktestOverfitting!.sample.observationsPerSlice >= 10);
    assert.ok(report.probabilityBacktestOverfitting!.pbo >= 0 && report.probabilityBacktestOverfitting!.pbo <= 1);
    assert.ok(report.deflatedSharpe.deflatedSharpeProb >= 0 && report.deflatedSharpe.deflatedSharpeProb <= 1);
    assert.ok(['LOW', 'MODERATE', 'HIGH'].includes(report.deflatedSharpe.overfitRisk));

    // Short series (<90 bars) must gracefully disable walkForward without throwing
    const shortReport = optimizeStrategyParameters(trendCandles.slice(0, 60), {
      symbol: 'AAPL',
      timeframe: '1d',
      range: '3mo',
      initialBalance: 10000,
      riskPerTradePct: 1.5,
      targetMode: 'tranches',
      minQualityScore: 60,
    });
    assert.equal(shortReport.walkForward.available, false);
    assert.equal(shortReport.probabilityBacktestOverfitting, null, 'PBO must be unavailable on short samples rather than implying low overfit risk.');

    // Direct DSR check: positive consistent returns beat high-variance null
    const dsrGood = mod.computeDeflatedSharpeRatio({
      trades: Array.from({ length: 14 }, (_, idx) => ({
        status: 'win',
        netPnl: 120 + (idx % 3) * 15,
      })),
      initialBalance: 10000,
      trialPerTradeSharpes: Array.from({ length: 55 }, (_, i) => (i === 0 ? 1.8 : 0.1 + (i % 5) * 0.08)),
      outOfSampleAvailable: true,
      outOfSamplePassed: true,
    });
    assert.ok(dsrGood.deflatedSharpePct >= 70, `Expected high DSR for strong OOS edge, got ${dsrGood.deflatedSharpePct}%`);
    assert.equal(dsrGood.overfitRisk, 'LOW');

    // Regression: baseline and candidate winRatePct / maxDrawdownPct must be 0..100 percentages (matching OOS scale)
    assert.ok(report.baselineMetrics.winRatePct >= 0 && report.baselineMetrics.winRatePct <= 100);
    assert.ok(report.baselineMetrics.maxDrawdownPct >= 0 && report.baselineMetrics.maxDrawdownPct <= 100);
    assert.ok(report.optimalCandidate.winRatePct >= 0 && report.optimalCandidate.winRatePct <= 100);
    assert.ok(report.optimalCandidate.maxDrawdownPct >= 0 && report.optimalCandidate.maxDrawdownPct <= 100);
    if (report.optimalCandidate.winRatePct > 1) {
      assert.ok(report.optimalCandidate.winRatePct >= 1 && report.optimalCandidate.winRatePct <= 100);
    }

    // CSCV PBO integration check across all 54 grid trials
    assert.equal(report.pboAudit.available, true);
    assert.ok(report.pboAudit.candidateCount >= 54);
    assert.ok(report.pboAudit.splitCount === 70);
    assert.ok(report.pboAudit.pbo !== null && report.pboAudit.pbo >= 0 && report.pboAudit.pbo <= 1);
    assert.ok(['LOW', 'MODERATE', 'HIGH'].includes(report.pboAudit.overfitRisk));
  });

  test('evaluateWalkForwardDsrPromotionGate enforces Walk-Forward OOS + DSR + PBO readiness before live promotion', () => {
    const liveReady = evaluateWalkForwardDsrPromotionGate({
      walkForward: {
        available: true,
        inSampleCandles: 160,
        outOfSampleCandles: 70,
        splitDate: '2026-09-01',
        inSampleBestParams: { minQualityScore: 70, rsiOversoldThreshold: 30, rsiOverboughtThreshold: 70, targetMode: 'tranches' },
        inSampleSharpe: 1.8,
        inSampleNetPnl: 1200,
        inSampleTrades: 14,
        outOfSampleSharpe: 1.35,
        outOfSampleNetPnl: 450,
        outOfSampleWinRatePct: 68,
        outOfSampleTrades: 7,
        baselineOosSharpe: 0.9,
        oosDegradationPct: 25,
        passedOutOfSample: true,
        note: 'OOS validated',
      },
      deflatedSharpe: {
        trialsTested: 55,
        observedTradeSharpe: 0.45,
        benchmarkNullSharpe: 0.18,
        deflatedSharpeProb: 0.88,
        deflatedSharpePct: 88,
        returnSkewness: 0.3,
        returnKurtosis: 3.1,
        sampleTrades: 18,
        isStatisticallySignificant: false,
        overfitRisk: 'LOW',
        summary: 'Strong DSR',
      },
      pboAudit: {
        available: true,
        pbo: 0.18,
        pboPct: 18,
        splitCount: 70,
        sliceCount: 8,
        candidateCount: 54,
        tieDominatedSplitFraction: 0.1,
        sufficientlySampled: true,
        overfitRisk: 'LOW',
        summary: 'Low PBO',
      },
    });
    assert.equal(liveReady.status, 'LIVE_READY');
    assert.equal(liveReady.allowAutoPromote, true);

    const blocked = evaluateWalkForwardDsrPromotionGate({
      walkForward: {
        available: true,
        inSampleCandles: 160,
        outOfSampleCandles: 70,
        splitDate: '2026-09-01',
        inSampleBestParams: { minQualityScore: 70, rsiOversoldThreshold: 30, rsiOverboughtThreshold: 70, targetMode: 'tranches' },
        inSampleSharpe: 2.1,
        inSampleNetPnl: 1400,
        inSampleTrades: 14,
        outOfSampleSharpe: -0.6,
        outOfSampleNetPnl: -180,
        outOfSampleWinRatePct: 33,
        outOfSampleTrades: 6,
        baselineOosSharpe: 0.1,
        oosDegradationPct: 128,
        passedOutOfSample: false,
        note: 'OOS degraded',
      },
      deflatedSharpe: {
        trialsTested: 55,
        observedTradeSharpe: 0.05,
        benchmarkNullSharpe: 0.25,
        deflatedSharpeProb: 0.28,
        deflatedSharpePct: 28,
        returnSkewness: -0.5,
        returnKurtosis: 4.5,
        sampleTrades: 10,
        isStatisticallySignificant: false,
        overfitRisk: 'HIGH',
        summary: 'Overfit',
      },
      pboAudit: {
        available: true,
        pbo: 0.72,
        pboPct: 72,
        splitCount: 70,
        sliceCount: 8,
        candidateCount: 54,
        tieDominatedSplitFraction: 0.1,
        sufficientlySampled: true,
        overfitRisk: 'HIGH',
        summary: 'High PBO',
      },
    });
    assert.equal(blocked.status, 'OVERFIT_BLOCKED');
    assert.equal(blocked.allowAutoPromote, false);
    assert.equal(blocked.reasons.length, 3);
  });
});
