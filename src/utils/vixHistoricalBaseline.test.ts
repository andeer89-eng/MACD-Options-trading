import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIX_HISTORICAL_META,
  VIX_HISTORICAL_QUANTILES_1990_2026,
  classifyVixHistoricalRegime,
  computeVix5dVelocityPct,
  computeVixHistoricalPercentile,
  formatVixHistoricalRegimeLabel,
} from './vixHistoricalBaseline.ts';

test('VIX empirical CDF quantiles are monotonic and bounded 1990-2026', () => {
  assert.equal(VIX_HISTORICAL_QUANTILES_1990_2026.length, 101);
  assert.equal(VIX_HISTORICAL_META.sampleCount, 9329);
  for (let i = 1; i < VIX_HISTORICAL_QUANTILES_1990_2026.length; i++) {
    assert.ok(
      VIX_HISTORICAL_QUANTILES_1990_2026[i] >= VIX_HISTORICAL_QUANTILES_1990_2026[i - 1],
      `Expected monotonic quantiles at P${i}`,
    );
  }
});

test('computeVixHistoricalPercentile maps key regimes accurately', () => {
  assert.equal(computeVixHistoricalPercentile(null), null);
  assert.equal(computeVixHistoricalPercentile(0), null);
  assert.equal(computeVixHistoricalPercentile(9.0), 0);
  assert.equal(computeVixHistoricalPercentile(85.0), 100);

  const pMedian = computeVixHistoricalPercentile(17.58);
  assert.equal(pMedian, 50);

  const p25 = computeVixHistoricalPercentile(14.01);
  assert.equal(p25, 25);

  const p75 = computeVixHistoricalPercentile(22.68);
  assert.equal(p75, 75);

  const p90 = computeVixHistoricalPercentile(28.48);
  assert.equal(p90, 90);

  // VIX ~18.38 from 2026-12-02 sits just above historical median
  const pLatest = computeVixHistoricalPercentile(18.38)!;
  assert.ok(pLatest > 53 && pLatest < 56, `Expected ~54.5th pct, got ${pLatest}`);
});

test('classifyVixHistoricalRegime categorizes tail vs compressed regimes cleanly', () => {
  assert.equal(classifyVixHistoricalRegime(15), 'COMPRESSED_BOTTOM_QUARTILE');
  assert.equal(classifyVixHistoricalRegime(54), 'NORMAL_MEDIAN');
  assert.equal(classifyVixHistoricalRegime(82), 'ELEVATED_TOP_QUARTILE');
  assert.equal(classifyVixHistoricalRegime(92), 'STRESS_TOP_DECILE');
  assert.equal(classifyVixHistoricalRegime(98), 'TAIL_CRISIS_TOP_5PCT');
  assert.equal(classifyVixHistoricalRegime(null), 'UNAVAILABLE');
  assert.ok(formatVixHistoricalRegimeLabel('TAIL_CRISIS_TOP_5PCT').includes('Top 5%'));
});

test('computeVix5dVelocityPct detects VIX spikes and invalid inputs', () => {
  assert.equal(computeVix5dVelocityPct([{ close: 15 }, { close: 16 }]), null);
  const spikeSeries = [14, 14.5, 15, 17, 19, 21].map((close) => ({ close }));
  assert.equal(computeVix5dVelocityPct(spikeSeries), 50.0);
});
