import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  acquirePortfolioCycleLock,
  evaluatePortfolioRisk,
  evaluateLongOptionOrderRisk,
  evaluateShortPutOrderRisk,
  evaluateVerticalCreditSpreadOrderRisk,
  isDefinedRiskVerticalCreditSpreadLegs,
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

  it('validates Bull Put & Bear Call vertical credit spreads under 1% equity and pairs protective wings cleanly', () => {
    const bullPut = evaluateVerticalCreditSpreadOrderRisk({
      shortSymbol: 'SPY261218P00560000',
      longSymbol: 'SPY261218P00555000',
      contracts: 1,
      netCreditPerShare: 1.15,
      equity: 100_000,
    });
    assert.equal(bullPut.allowed, true);
    assert.equal(bullPut.spreadType, 'BULL_PUT_CREDIT_SPREAD');
    assert.equal(bullPut.width, 5);
    assert.equal(bullPut.maxLossUsd, 385);
    assert.equal(bullPut.maxLossPct, 0.39);

    const tooWide = evaluateVerticalCreditSpreadOrderRisk({
      shortSymbol: 'SPY261218P00560000',
      longSymbol: 'SPY261218P00545000',
      contracts: 1,
      netCreditPerShare: 1.5,
      equity: 100_000,
    });
    assert.equal(tooWide.allowed, false);
    assert.equal(tooWide.maxLossUsd, 1350);

    const bearCallLegs = [
      { symbol: 'QQQ261218C00520000', side: 'sell' as const, ratio_qty: 1, position_intent: 'sell_to_open' as const },
      { symbol: 'QQQ261218C00525000', side: 'buy' as const, ratio_qty: 1, position_intent: 'buy_to_open' as const },
    ];
    const bearCallCheck = isDefinedRiskVerticalCreditSpreadLegs(bearCallLegs);
    assert.equal(bearCallCheck.valid, true);
    assert.equal(bearCallCheck.spreadType, 'BEAR_CALL_CREDIT_SPREAD');
    assert.equal(bearCallCheck.width, 5);

    const pairedReport = evaluatePortfolioRisk(baseParams({
      positions: [
        { symbol: 'QQQ261218C00520000', asset_class: 'us_option', qty: -1, side: 'short', market_value: -150 },
        { symbol: 'QQQ261218C00525000', asset_class: 'us_option', qty: 1, side: 'long', market_value: 60 },
      ],
      openOrders: [
        {
          symbol: 'SPY261218P00560000',
          asset_class: 'us_option',
          order_class: 'mleg',
          side: 'sell',
          qty: 1,
          status: 'accepted',
          legs: [
            { symbol: 'SPY261218P00560000', side: 'sell', ratio_qty: 1 },
            { symbol: 'SPY261218P00555000', side: 'buy', ratio_qty: 1 },
          ],
        },
      ],
    }));

    assert.equal(pairedReport.allowNewEntries, true);
    assert.equal(pairedReport.shortPutCollateralUsd, 500, 'Pending SPY Bull Put $5 spread = $500 collateral (not $56k naked) and QQQ Bear Call wings pair cleanly');

    const pairedPutPosReport = evaluatePortfolioRisk(baseParams({
      positions: [
        { symbol: 'SPY261218P00560000', asset_class: 'us_option', qty: -1, side: 'short', market_value: -180, delta: -0.22, gamma: 0.01 },
        { symbol: 'SPY261218P00555000', asset_class: 'us_option', qty: 1, side: 'long', market_value: 75, delta: -0.14, gamma: 0.01 },
      ],
    }));
    assert.equal(pairedPutPosReport.allowNewEntries, true);
    assert.equal(pairedPutPosReport.shortPutCollateralUsd, 500, 'Open SPY Bull Put $5 spread pairs short+long put legs = $500 collateral');
  });
});

