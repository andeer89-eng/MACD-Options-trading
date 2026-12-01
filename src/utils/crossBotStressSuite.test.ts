import assert from 'node:assert/strict';
import test from 'node:test';
import { runCrossBotPortfolioStressSuite } from './crossBotStressSuite.ts';

test('runCrossBotPortfolioStressSuite passes all cross-bot stress, Gamma, ±1.0 fallback, and collateral invariants', () => {
  const report = runCrossBotPortfolioStressSuite();
  assert.equal(report.overallStatus, 'PASS');
  assert.equal(report.scenariosPassed, report.totalScenarios);
  assert.equal(report.collateralAndMaxLossSeparateVerified, true);

  const fallbackScenario = report.scenarios.find(
    (s) => s.scenarioId === 'MISSING_OR_STALE_DELTA_FALLBACK',
  );
  assert.ok(fallbackScenario);
  assert.equal(fallbackScenario.fallbackPositionCount, 3);
  assert.equal(fallbackScenario.netDeltaUsd, 25_000);
});

test('runCrossBotPortfolioStressSuite supports custom stress shock and custom positions', () => {
  const report = runCrossBotPortfolioStressSuite({
    customStressShockPct: -0.2,
    customEquity: 100_000,
    customPositions: [
      {
        symbol: 'SPY',
        asset_class: 'us_equity',
        qty: 100,
        side: 'long',
        market_value: 50_000,
        underlyingPrice: 500,
      },
    ],
  });
  const custom = report.scenarios.find((s) => s.scenarioId === 'CUSTOM_PORTFOLIO_STRESS');
  assert.ok(custom);
  assert.equal(custom.invariantPassed, true);
  assert.equal(custom.adverseStressLossUsd, 10_000);
});
