import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  acquirePortfolioCycleLock,
  evaluatePortfolioRisk,
  evaluateLongOptionOrderRisk,
  evaluateShortPutOrderRisk,
  type PortfolioEquityPoint,
} from './portfolioRiskEngine.ts';

const now = new Date('2026-11-27T20:00:00.000Z');
const fetchedAt = now.toISOString();
function history(currentEquity = 100_000): PortfolioEquityPoint[] {
  return Array.from({ length: 40 }, (_, index) => ({
    timestamp: Math.floor((now.getTime() - (39 - index) * 86_400_000) / 1000),
    equity: currentEquity,
  }));
}
function baseParams(overrides: Partial<Parameters<typeof evaluatePortfolioRisk>[0]> = {}) {
  return {
    account: {
      equity: 100_000,
      day_pnl_pct: 0,
      status: 'ACTIVE',
      trading_blocked: false,
      account_blocked: false,
      trade_suspended_by_user: false,
    },
    positions: [],
    openOrders: [],
    equityHistory: history(),
    fetchedAt,
    now,
    ...overrides,
  };
}

describe('portfolioRiskEngine', () => {
  it('blocks new entries at the daily broker equity loss limit', () => {
    const report = evaluatePortfolioRisk(baseParams({
      account: { ...baseParams().account!, day_pnl_pct: -2.1 },
    }));
    assert.equal(report.allowNewEntries, false);
    assert.equal(report.status, 'HALTED');
    assert.ok(report.reasons.some((reason) => reason.includes('Daily drawdown')));
  });

  it('blocks when weekly or monthly equity baselines breach their limits', () => {
    const points = history(100_000);
    const weekCutoff = Math.floor((now.getTime() - 7 * 86_400_000) / 1000);
    const monthCutoff = Math.floor((now.getTime() - 30 * 86_400_000) / 1000);
    points.forEach((point) => {
      if (point.timestamp <= weekCutoff) point.equity = 105_500;
      if (point.timestamp <= monthCutoff) point.equity = 109_000;
    });
    const report = evaluatePortfolioRisk(baseParams({ equityHistory: points }));
    assert.equal(report.allowNewEntries, false);
    assert.ok((report.weeklyDrawdownPct ?? 0) >= 5);
    assert.ok((report.monthlyDrawdownPct ?? 0) >= 8);
  });

  it('measures weekly and monthly drawdown from each rolling window high-water mark', () => {
    const points = history(100_000);
    points.push({
      timestamp: Math.floor((now.getTime() - 3 * 86_400_000) / 1000),
      equity: 105_000,
    });
    points.push({
      timestamp: Math.floor((now.getTime() - 20 * 86_400_000) / 1000),
      equity: 115_000,
    });
    const report = evaluatePortfolioRisk(baseParams({ equityHistory: points }));
    assert.equal(report.weeklyDrawdownPct, 4.76);
    assert.equal(report.monthlyDrawdownPct, 13.04);
    assert.equal(report.allowNewEntries, false);
    assert.ok(report.reasons.some(reason => reason.includes('Monthly drawdown')));
  });

  it('fails closed if rolling equity history is missing or stale', () => {
    const report = evaluatePortfolioRisk(baseParams({ equityHistory: [] }));
    assert.equal(report.allowNewEntries, false);
    assert.equal(report.status, 'DATA_INVALID');
    assert.ok(report.reasons.some((reason) => reason.includes('Weekly equity baseline unavailable')));
  });

  it('uses inception equity baseline for young accounts (<30d and <7d) and still enforces HWM drawdowns', () => {
    const nineDayHistory: PortfolioEquityPoint[] = Array.from({ length: 9 }, (_, index) => ({
      timestamp: Math.floor((now.getTime() - (8 - index) * 86_400_000) / 1000),
      equity: 10_000 + index * 20,
    }));
    const youngOk = evaluatePortfolioRisk(baseParams({
      account: { ...baseParams().account!, equity: 10_160 },
      equityHistory: nineDayHistory,
    }));
    assert.equal(youngOk.allowNewEntries, true);
    assert.equal(youngOk.status, 'OK');
    assert.equal(youngOk.weeklyDrawdownPct, 0);
    assert.equal(youngOk.monthlyDrawdownPct, 0);

    const threeDayWithDrawdown: PortfolioEquityPoint[] = [
      { timestamp: Math.floor((now.getTime() - 2 * 86_400_000) / 1000), equity: 10_000 },
      { timestamp: Math.floor((now.getTime() - 1 * 86_400_000) / 1000), equity: 11_000 },
      { timestamp: Math.floor(now.getTime() / 1000), equity: 10_300 },
    ];
    const youngBreach = evaluatePortfolioRisk(baseParams({
      account: { ...baseParams().account!, equity: 10_300 },
      equityHistory: threeDayWithDrawdown,
    }));
    assert.equal(youngBreach.allowNewEntries, false);
    assert.equal(youngBreach.status, 'HALTED');
    assert.ok((youngBreach.weeklyDrawdownPct ?? 0) >= 5);
  });

  it('caps short-put collateral at 50% of equity, including pending short puts', () => {
    const report = evaluatePortfolioRisk(baseParams({
      positions: [{
        symbol: 'SPY261218P00560000',
        asset_class: 'us_option',
        qty: -1,
        side: 'short',
        market_value: -250,
      }],
      openOrders: [{
        symbol: 'QQQ261218P00400000',
        asset_class: 'us_option',
        side: 'sell',
        qty: 1,
        status: 'accepted',
      }],
    }));
    assert.equal(report.shortPutCollateralUsd, 96_000);
    assert.equal(report.allowNewEntries, false);
    assert.ok(report.reasons.some((reason) => reason.includes('Cash-secured put collateral')));
  });

  it('includes estimated pending equity order notional in gross exposure', () => {
    const report = evaluatePortfolioRisk(baseParams({
      openOrders: [{
        symbol: 'AAPL', asset_class: 'us_equity', side: 'buy',
        qty: 1, status: 'accepted', estimated_exposure_usd: 160_000,
      }],
    }));
    assert.equal(report.grossExposureUsd, 160_000);
    assert.equal(report.grossExposurePct, 160);
    assert.equal(report.allowNewEntries, false);
    assert.ok(report.reasons.some((reason) => reason.includes('Gross exposure')));
  });

  it('includes long-option maximum premium loss for positions and pending buy orders', () => {
    const report = evaluatePortfolioRisk(baseParams({
      positions: [{
        symbol: 'AAPL261218C00180000',
        asset_class: 'us_option',
        qty: 1,
        side: 'long',
        market_value: 100,
        option_max_loss_usd: 250,
      }],
      openOrders: [{
        symbol: 'MSFT261218P00300000',
        asset_class: 'us_option',
        side: 'buy',
        qty: 2,
        status: 'accepted',
        estimated_exposure_usd: 220,
      }],
    }));
    assert.equal(report.grossExposureUsd, 470);
    assert.equal(report.allowNewEntries, true);
  });

  it('fails closed when an unmodeled naked short-call position or working sell exists', () => {
    const positionReport = evaluatePortfolioRisk(baseParams({
      positions: [{
        symbol: 'AAPL261218C00180000',
        asset_class: 'us_option',
        qty: -1,
        side: 'short',
        market_value: -250,
      }],
    }));
    assert.equal(positionReport.allowNewEntries, false);
    assert.ok(positionReport.reasons.some(reason => reason.includes('Unmodeled short-call position')));

    const orderReport = evaluatePortfolioRisk(baseParams({
      openOrders: [{
        symbol: 'MSFT261218C00300000',
        asset_class: 'us_option',
        side: 'sell',
        qty: 1,
        status: 'accepted',
      }],
    }));
    assert.equal(orderReport.allowNewEntries, false);
    assert.ok(orderReport.reasons.some(reason => reason.includes('Unmodeled short-call working order')));
  });

  it('caps long-option max loss at 1% of account equity per new order', () => {
    const accepted = evaluateLongOptionOrderRisk({
      symbol: 'AAPL261218C00180000',
      contracts: 1,
      premiumPerShare: 5,
      equity: 100_000,
    });
    assert.equal(accepted.allowed, true);
    assert.equal(accepted.maxLossUsd, 500);
    const rejected = evaluateLongOptionOrderRisk({
      symbol: 'AAPL261218C00180000',
      contracts: 1,
      premiumPerShare: 15,
      equity: 100_000,
    });
    assert.equal(rejected.allowed, false);
    assert.equal(rejected.maxLossUsd, 1_500);
  });

  it('limits worst-case risk of each new short put to 1% of equity', () => {
    const rejected = evaluateShortPutOrderRisk({
      symbol: 'SPY261218P00560000',
      contracts: 1,
      premiumPerShare: 2.5,
      equity: 100_000,
    });
    assert.equal(rejected.allowed, false);
    assert.equal(rejected.maxLossUsd, 55_750);
    const accepted = evaluateShortPutOrderRisk({
      symbol: 'XYZ261218P00005000',
      contracts: 1,
      premiumPerShare: 0.1,
      equity: 100_000,
    });
    assert.equal(accepted.allowed, true);
  });

  it('shares a single cycle lock across equity and options automation and releases it once', () => {
    const release = acquirePortfolioCycleLock('equity');
    assert.equal(typeof release, 'function');
    assert.equal(acquirePortfolioCycleLock('options'), null);
    release?.();
    const next = acquirePortfolioCycleLock('options');
    assert.equal(typeof next, 'function');
    next?.();
  });

  it('aggregates cross-bot signed delta exposure across STOCK and OPTION by underlying and sector', () => {
    const report = evaluatePortfolioRisk(baseParams({
      positions: [
        {
          symbol: 'NVDA',
          asset_class: 'us_equity',
          qty: 200,
          side: 'long',
          market_value: 30_000,
          underlyingPrice: 150,
          sector: 'Information Technology',
        },
        {
          symbol: 'NVDA261218P00140000',
          asset_class: 'us_option',
          qty: -5,
          side: 'short',
          market_value: -1_500,
          delta: -0.30,
          gamma: 0.02,
          deltaTimestampMs: now.getTime() - 10_000,
          underlyingPrice: 150,
          sector: 'Information Technology',
        },
      ],
      limits: {
        maxShortPutCollateralPct: 90,
        maxUnderlyingDeltaPct: 50,
        maxSectorDeltaPct: 80,
      },
    }));

    // Stock delta USD = 200 * 1.0 * 150 = +$30,000
    // Short Put delta USD = (-5) * (-0.30) * 100 * 150 = +$22,500
    // Net NVDA delta = +$52,500 (52.5% of $100,000 equity -> exceeds 50% underlying cap!)
    assert.equal(report.crossBotConcentration.byUnderlying.length, 1);
    const nvda = report.crossBotConcentration.byUnderlying[0];
    assert.equal(nvda.underlying, 'NVDA');
    assert.equal(nvda.hasStockAndOptionOverlap, true);
    assert.equal(nvda.stockDeltaUsd, 30_000);
    assert.equal(nvda.optionDeltaUsd, 22_500);
    assert.equal(nvda.netDeltaUsd, 52_500);
    assert.equal(nvda.deltaFallbackUsed, false);
    assert.equal(report.allowNewEntries, false);
    assert.ok(report.reasons.some((r) => r.includes('Cross-bot underlying delta exposure for NVDA')));
  });

  it('uses conservative ±1.0 delta fallback (never zero) when option delta is missing or stale', () => {
    const report = evaluatePortfolioRisk(baseParams({
      positions: [
        {
          symbol: 'AAPL261218P00200000',
          asset_class: 'us_option',
          qty: -2,
          side: 'short',
          market_value: -400,
          // delta omitted -> must fall back to -1.0 contract delta -> +2 * 100 * 200 = +$40,000
        },
        {
          symbol: 'MSFT261218P00300000',
          asset_class: 'us_option',
          qty: 1,
          side: 'long',
          market_value: 300,
          delta: -0.25,
          deltaTimestampMs: now.getTime() - 600_000, // stale (> 120s) -> fallback to -1.0 -> -$30,000
        },
      ],
      limits: {
        maxShortPutCollateralPct: 90,
        maxUnderlyingDeltaPct: 80,
      },
    }));

    assert.equal(report.crossBotConcentration.fallbackPositionCount, 2);
    assert.deepEqual(
      report.crossBotConcentration.staleOrMissingDeltaSymbols,
      ['AAPL261218P00200000', 'MSFT261218P00300000'],
    );
    const aapl = report.crossBotConcentration.byUnderlying.find((u) => u.underlying === 'AAPL');
    const msft = report.crossBotConcentration.byUnderlying.find((u) => u.underlying === 'MSFT');
    assert.equal(aapl?.optionDeltaUsd, 40_000);
    assert.equal(aapl?.deltaFallbackUsed, true);
    assert.equal(msft?.optionDeltaUsd, -30_000);
    assert.equal(msft?.deltaFallbackUsed, true);
  });

  it('computes -10% underlying stress loss including Gamma convexity and halts on stress breach', () => {
    const report = evaluatePortfolioRisk(baseParams({
      positions: [
        {
          symbol: 'SPY261218P00480000',
          asset_class: 'us_option',
          qty: -5,
          side: 'short',
          market_value: -1_500,
          delta: -0.20,
          gamma: 0.02,
          deltaTimestampMs: now.getTime() - 5_000,
          underlyingPrice: 500,
        },
      ],
      limits: {
        maxShortPutCollateralPct: 300, // isolate stress limit check
        maxUnderlyingDeltaPct: 100,
        maxSectorDeltaPct: 100,
        maxPortfolioStressLossPct: 15,
      },
    }));

    // Short 5 puts @ S=500, dS=-50, delta=-0.20, gamma=0.02:
    // delta term = -5*100*(-0.20 * -50) = -500 * 10 = -$5,000
    // gamma term = -5*100*(0.5 * 0.02 * 2500) = -500 * 25 = -$12,500
    // total stress P&L = -$17,500 (17.5% adverse stress loss > 15% limit)
    assert.equal(report.crossBotConcentration.totalStressPnlUsd, -17_500);
    assert.equal(report.crossBotConcentration.adverseStressLossUsd, 17_500);
    assert.equal(report.crossBotConcentration.adverseStressLossPct, 17.5);
    assert.equal(report.allowNewEntries, false);
    assert.ok(report.reasons.some((r) => r.includes('Cross-bot -10% underlying stress loss')));
  });

  it('aggregates signed Vega and Theta across option positions by underlying and sector', () => {
    const report = evaluatePortfolioRisk(baseParams({
      positions: [
        {
          symbol: 'AAPL261218C00200000',
          asset_class: 'us_option',
          qty: 2,
          side: 'long',
          market_value: 600,
          delta: 0.55,
          gamma: 0.03,
          vega: 0.10,
          theta: -0.05,
          deltaTimestampMs: now.getTime() - 5_000,
          underlyingPrice: 200,
          sector: 'Information Technology',
        },
        {
          symbol: 'SPY261218P00500000',
          asset_class: 'us_option',
          qty: -1,
          side: 'short',
          market_value: -900,
          delta: -0.25,
          gamma: 0.02,
          vega: 0.50,
          theta: -0.08,
          deltaTimestampMs: now.getTime() - 5_000,
          underlyingPrice: 500,
          sector: 'ETF',
        },
      ],
      limits: {
        maxShortPutCollateralPct: 90,
        maxUnderlyingDeltaPct: 100,
        maxSectorDeltaPct: 100,
        maxPortfolioStressLossPct: 100,
      },
    }));

    // Long 2 AAPL calls: Vega = 2 * 0.10 * 100 = +$20/vol point; Theta = 2 * -0.05 * 100 = -$10/day.
    // Short 1 SPY put: Vega = -1 * 0.50 * 100 = -$50/vol point; Theta = -1 * -0.08 * 100 = +$8/day.
    assert.equal(report.crossBotConcentration.netVegaUsdPerVolPoint, -30);
    assert.equal(report.crossBotConcentration.grossVegaUsdPerVolPoint, 70);
    assert.equal(report.crossBotConcentration.netThetaUsdPerDay, -2);
    assert.deepEqual(report.crossBotConcentration.optionGreeksCoverage, {
      optionPositionCount: 2,
      optionOrderCount: 0,
      vegaPricedCount: 2,
      thetaPricedCount: 2,
      missingVegaSymbols: [],
      missingThetaSymbols: [],
      status: 'COMPLETE',
    });

    const aapl = report.crossBotConcentration.byUnderlying.find((u) => u.underlying === 'AAPL');
    const spy = report.crossBotConcentration.byUnderlying.find((u) => u.underlying === 'SPY');
    assert.equal(aapl?.vegaUsdPerVolPoint, 20);
    assert.equal(aapl?.thetaUsdPerDay, -10);
    assert.equal(spy?.vegaUsdPerVolPoint, -50);
    assert.equal(spy?.thetaUsdPerDay, 8);

    const tech = report.crossBotConcentration.bySector.find((s) => s.sector === 'Information Technology');
    const etf = report.crossBotConcentration.bySector.find((s) => s.sector === 'ETF');
    assert.equal(tech?.vegaUsdPerVolPoint, 20);
    assert.equal(tech?.thetaUsdPerDay, -10);
    assert.equal(etf?.vegaUsdPerVolPoint, -50);
    assert.equal(etf?.thetaUsdPerDay, 8);
  });

  it('sums gross Vega from absolute position contributions instead of netting within an underlying', () => {
    const report = evaluatePortfolioRisk(baseParams({
      positions: [
        {
          symbol: 'AAPL261218C00200000',
          asset_class: 'us_option',
          qty: 1,
          side: 'long',
          market_value: 300,
          delta: 0.50,
          gamma: 0.03,
          vega: 0.10,
          theta: -0.05,
          deltaTimestampMs: now.getTime() - 5_000,
          underlyingPrice: 200,
          sector: 'Information Technology',
        },
        {
          symbol: 'AAPL261218C00210000',
          asset_class: 'us_option',
          qty: 1,
          side: 'short',
          market_value: -200,
          delta: 0.40,
          gamma: 0.02,
          vega: 0.10,
          theta: -0.03,
          deltaTimestampMs: now.getTime() - 5_000,
          underlyingPrice: 200,
          sector: 'Information Technology',
        },
      ],
      limits: {
        maxShortPutCollateralPct: 90,
        maxUnderlyingDeltaPct: 100,
        maxSectorDeltaPct: 100,
        maxPortfolioStressLossPct: 100,
      },
    }));

    // The two same-underlying contributions are +$10 and -$10. Net is zero,
    // but gross must still report the $20 of absolute Vega at risk.
    assert.equal(report.crossBotConcentration.netVegaUsdPerVolPoint, 0);
    assert.equal(report.crossBotConcentration.grossVegaUsdPerVolPoint, 20);
    assert.equal(report.crossBotConcentration.byUnderlying[0]?.vegaUsdPerVolPoint, 0);
    assert.equal(report.crossBotConcentration.optionGreeksCoverage.status, 'COMPLETE');
  });

  it('does not let working close orders offset the held option Vega/Theta', () => {
    const position = {
      symbol: 'AAPL261218C00200000',
      asset_class: 'us_option',
      qty: 1,
      side: 'long' as const,
      market_value: 500,
      delta: 0.50,
      gamma: 0.03,
      vega: 0.10,
      theta: -0.05,
      deltaTimestampMs: now.getTime() - 5_000,
      underlyingPrice: 200,
      sector: 'Information Technology',
    };
    const closingOrder = {
      symbol: position.symbol,
      asset_class: 'us_option',
      side: 'sell' as const,
      qty: 1,
      status: 'new',
    };

    for (const order of [
      closingOrder,
      { ...closingOrder, vega: 0.10, theta: -0.05, deltaTimestampMs: now.getTime() - 5_000 },
    ]) {
      const report = evaluatePortfolioRisk(baseParams({
        positions: [position],
        openOrders: [order],
        limits: {
          maxShortPutCollateralPct: 90,
          maxUnderlyingDeltaPct: 100,
          maxSectorDeltaPct: 100,
          maxPortfolioStressLossPct: 100,
        },
      }));

      // The close order is still working and the position is still held until
      // the fill, so the position's Vega/Theta must stand on their own.
      assert.equal(report.crossBotConcentration.netVegaUsdPerVolPoint, 10);
      assert.equal(report.crossBotConcentration.grossVegaUsdPerVolPoint, 10);
      assert.equal(report.crossBotConcentration.netThetaUsdPerDay, -5);
      assert.equal(report.crossBotConcentration.optionGreeksCoverage.optionOrderCount, 0);
      assert.equal(report.crossBotConcentration.optionGreeksCoverage.status, 'COMPLETE');
      assert.deepEqual(report.crossBotConcentration.optionGreeksCoverage.missingVegaSymbols, []);
      assert.deepEqual(report.crossBotConcentration.optionGreeksCoverage.missingThetaSymbols, []);
    }
  });

  it('marks Vega/Theta coverage PARTIAL when one Greek is missing or stale and never fabricates it', () => {
    const report = evaluatePortfolioRisk(baseParams({
      positions: [
        {
          symbol: 'AAPL261218C00200000',
          asset_class: 'us_option',
          qty: 1,
          side: 'long',
          market_value: 300,
          delta: 0.50,
          gamma: 0.03,
          vega: 0.10,
          theta: -0.05,
          deltaTimestampMs: now.getTime() - 5_000,
          underlyingPrice: 200,
        },
        {
          symbol: 'MSFT261218P00400000',
          asset_class: 'us_option',
          qty: 1,
          side: 'long',
          market_value: 400,
          delta: -0.40,
          vega: 0.20,
          theta: null,
          deltaTimestampMs: now.getTime() - 5_000,
          underlyingPrice: 400,
        },
        {
          symbol: 'SPY261218P00500000',
          asset_class: 'us_option',
          qty: -1,
          side: 'short',
          market_value: -900,
          delta: -0.20,
          vega: 0.40,
          theta: -0.06,
          deltaTimestampMs: now.getTime() - 600_000, // stale > 120s
          underlyingPrice: 500,
        },
      ],
      limits: {
        maxShortPutCollateralPct: 90,
        maxUnderlyingDeltaPct: 100,
        maxSectorDeltaPct: 100,
        maxPortfolioStressLossPct: 100,
      },
    }));

    // Only the AAPL call has both Greeks; MSFT has Vega but no Theta; stale SPY has neither.
    assert.equal(report.crossBotConcentration.netVegaUsdPerVolPoint, 30);
    assert.equal(report.crossBotConcentration.grossVegaUsdPerVolPoint, 30);
    assert.equal(report.crossBotConcentration.netThetaUsdPerDay, -5);
    assert.equal(report.crossBotConcentration.optionGreeksCoverage.status, 'PARTIAL');
    assert.equal(report.crossBotConcentration.optionGreeksCoverage.vegaPricedCount, 2);
    assert.equal(report.crossBotConcentration.optionGreeksCoverage.thetaPricedCount, 1);
    assert.deepEqual(report.crossBotConcentration.optionGreeksCoverage.missingVegaSymbols, [
      'SPY261218P00500000',
    ]);
    assert.deepEqual(report.crossBotConcentration.optionGreeksCoverage.missingThetaSymbols, [
      'MSFT261218P00400000',
      'SPY261218P00500000',
    ]);
    const spy = report.crossBotConcentration.byUnderlying.find((u) => u.underlying === 'SPY');
    assert.equal(spy?.vegaUsdPerVolPoint, 0);
    assert.equal(spy?.thetaUsdPerDay, 0);
  });

  it('reports option Greeks NOT_AVAILABLE without pricing and COMPLETE for equity-only books', () => {
    const optionOnly = evaluatePortfolioRisk(baseParams({
      positions: [{
        symbol: 'AAPL261218C00200000',
        asset_class: 'us_option',
        qty: 1,
        side: 'long',
        market_value: 300,
        delta: 0.50,
        gamma: 0.03,
        deltaTimestampMs: now.getTime() - 5_000,
        underlyingPrice: 200,
      }],
      limits: { maxUnderlyingDeltaPct: 100, maxSectorDeltaPct: 100, maxPortfolioStressLossPct: 100 },
    }));
    assert.equal(optionOnly.crossBotConcentration.netVegaUsdPerVolPoint, 0);
    assert.equal(optionOnly.crossBotConcentration.netThetaUsdPerDay, 0);
    assert.equal(optionOnly.crossBotConcentration.optionGreeksCoverage.status, 'NOT_AVAILABLE');
    assert.equal(optionOnly.crossBotConcentration.optionGreeksCoverage.vegaPricedCount, 0);
    assert.equal(optionOnly.crossBotConcentration.optionGreeksCoverage.thetaPricedCount, 0);
    assert.deepEqual(optionOnly.crossBotConcentration.optionGreeksCoverage.missingVegaSymbols, [
      'AAPL261218C00200000',
    ]);

    const equityOnly = evaluatePortfolioRisk(baseParams({
      positions: [{
        symbol: 'AAPL',
        asset_class: 'us_equity',
        qty: 100,
        side: 'long',
        market_value: 20_000,
        underlyingPrice: 200,
      }],
    }));
    assert.equal(equityOnly.crossBotConcentration.netVegaUsdPerVolPoint, 0);
    assert.equal(equityOnly.crossBotConcentration.netThetaUsdPerDay, 0);
    assert.equal(equityOnly.crossBotConcentration.optionGreeksCoverage.status, 'COMPLETE');
    assert.equal(equityOnly.crossBotConcentration.optionGreeksCoverage.optionPositionCount, 0);
  });

  it('includes working option order Vega/Theta without adding order delta exposure', () => {
    const report = evaluatePortfolioRisk(baseParams({
      openOrders: [{
        symbol: 'SPY261218P00500000',
        asset_class: 'us_option',
        side: 'sell',
        qty: 1,
        status: 'new',
        vega: 0.40,
        theta: -0.06,
        deltaTimestampMs: now.getTime() - 5_000,
      }],
      limits: {
        maxShortPutCollateralPct: 90,
        maxUnderlyingDeltaPct: 100,
        maxSectorDeltaPct: 100,
        maxPortfolioStressLossPct: 100,
      },
    }));

    // Short put order: Vega = -1 * 0.40 * 100 = -$40/vol point; Theta = -1 * -0.06 * 100 = +$6/day.
    assert.equal(report.crossBotConcentration.netVegaUsdPerVolPoint, -40);
    assert.equal(report.crossBotConcentration.netThetaUsdPerDay, 6);
    assert.equal(report.crossBotConcentration.netDeltaUsd, 0);
    assert.equal(report.crossBotConcentration.optionGreeksCoverage.optionOrderCount, 1);
    assert.equal(report.crossBotConcentration.optionGreeksCoverage.optionPositionCount, 0);
    assert.equal(report.crossBotConcentration.optionGreeksCoverage.vegaPricedCount, 1);
    assert.equal(report.crossBotConcentration.optionGreeksCoverage.thetaPricedCount, 1);
    assert.equal(report.crossBotConcentration.optionGreeksCoverage.status, 'COMPLETE');
  });
});

