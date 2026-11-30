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
});
