import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUT_WRITE_20Y_BENCHMARK_SUMMARY,
  computeEmpiricalSpyVrpPercentile,
  evaluatePutWriteVixVelocityRegime,
} from './putWriteHistoricalBenchmark.ts';

test('PUT_WRITE_20Y_BENCHMARK_SUMMARY preserves calibrated 2007-2026 risk-adjusted edge', () => {
  assert.equal(PUT_WRITE_20Y_BENCHMARK_SUMMARY.alignedTradingDays, 5011);
  assert.ok(
    PUT_WRITE_20Y_BENCHMARK_SUMMARY.putIndex.sharpeRatio >
      PUT_WRITE_20Y_BENCHMARK_SUMMARY.spxIndex.sharpeRatio,
  );
  assert.ok(
    Math.abs(PUT_WRITE_20Y_BENCHMARK_SUMMARY.putIndex.maxDrawdownPct) <
      Math.abs(PUT_WRITE_20Y_BENCHMARK_SUMMARY.spxIndex.maxDrawdownPct),
  );
});

test('evaluatePutWriteVixVelocityRegime identifies crisis expanding tail risk vs elevated mean-reversion sweet spot', () => {
  const crisisExpanding = evaluatePutWriteVixVelocityRegime(36.5, 14.0);
  assert.equal(crisisExpanding.regimeKey, 'CRISIS_EXPANDING_GE_33');
  assert.equal(crisisExpanding.avoidShortPut, true);
  assert.ok(crisisExpanding.scoreAdjustment < 0);

  const crisisFalling = evaluatePutWriteVixVelocityRegime(36.5, -8.5);
  assert.equal(crisisFalling.regimeKey, 'CRISIS_FALLING_GE_33');
  assert.equal(crisisFalling.avoidShortPut, false);
  assert.ok(crisisFalling.scoreAdjustment > 0);

  const sweetSpot = evaluatePutWriteVixVelocityRegime(24.0, -7.2);
  assert.equal(sweetSpot.regimeKey, 'ELEVATED_FALLING_20_TO_33');
  assert.equal(sweetSpot.action, 'SWEET_SPOT_RECOVERY');
  assert.equal(sweetSpot.avoidShortPut, false);
  assert.ok(sweetSpot.stat!.forward21dWinRatePct >= 79);

  const missing = evaluatePutWriteVixVelocityRegime(null, null);
  assert.equal(missing.regimeKey, 'UNAVAILABLE');
  assert.equal(missing.avoidShortPut, false);
});

test('computeEmpiricalSpyVrpPercentile interpolates quantiles across 2020-2024 SPY VRP CDF', () => {
  assert.equal(computeEmpiricalSpyVrpPercentile(null), null);
  const medianPct = computeEmpiricalSpyVrpPercentile(1.04);
  assert.equal(medianPct, 50);
  const p75 = computeEmpiricalSpyVrpPercentile(3.28);
  assert.equal(p75, 75);
  const cheap = computeEmpiricalSpyVrpPercentile(-4.85);
  assert.equal(cheap, 10);
});
