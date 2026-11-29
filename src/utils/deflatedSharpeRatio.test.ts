import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateDeflatedSharpeRatio,
  inverseStandardNormalCdf,
  standardNormalCdf,
} from './deflatedSharpeRatio.ts';

function sampleSharpe(returns: number[]): number {
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
    (returns.length - 1);
  return mean / Math.sqrt(variance);
}

function sampleReturns(count = 80): number[] {
  return Array.from({ length: count }, (_, index) =>
    0.0015 + Math.sin(index * 1.37) * 0.009 + Math.cos(index * 0.31) * 0.003
  );
}

test('normal CDF and inverse CDF match standard reference quantiles', () => {
  assert.ok(Math.abs(inverseStandardNormalCdf(0.5)) < 1e-12);
  assert.ok(Math.abs(inverseStandardNormalCdf(0.975) - 1.9599639845) < 1e-7);
  assert.ok(Math.abs(inverseStandardNormalCdf(0.1586552539) + 1) < 1e-6);
  assert.ok(Math.abs(standardNormalCdf(0) - 0.5) < 1e-7);
  assert.ok(Math.abs(standardNormalCdf(1) - 0.8413447461) < 2e-7);
});

test('Deflated Sharpe Ratio reports non-excess kurtosis and a multiple-testing threshold', () => {
  const returns = sampleReturns();
  const selectedSharpe = sampleSharpe(returns);
  const trialSharpes = [
    selectedSharpe,
    selectedSharpe + 0.08,
    selectedSharpe - 0.04,
    selectedSharpe + 0.13,
    selectedSharpe - 0.09,
    selectedSharpe + 0.03,
  ];
  const report = calculateDeflatedSharpeRatio({
    selectedStrategyReturns: returns,
    trialSharpeEstimates: trialSharpes,
    effectiveIndependentTrialCount: 6,
    options: { minimumTrialsForSufficiency: 6 },
  });

  assert.equal(report.method, 'BAILEY_LOPEZ_DE_PRADO_DEFLATED_SHARPE_RATIO');
  assert.equal(report.sample.observationCount, returns.length);
  assert.equal(report.sample.trialSharpeCount, trialSharpes.length);
  assert.equal(report.sample.effectiveIndependentTrialCount, 6);
  assert.equal(report.sample.sufficientlySampled, true);
  assert.equal(report.returnMoments.kurtosisConvention, 'NON_EXCESS_NORMAL_EQUALS_3');
  assert.ok(Number.isFinite(report.returnMoments.skewness));
  assert.ok(report.returnMoments.kurtosis >= 1);
  assert.ok(Math.abs(report.selectedStrategy.observedSharpe - selectedSharpe) < 1e-12);
  assert.ok(report.trialDistribution.expectedMaximumSharpe >= report.trialDistribution.meanSharpe);
  assert.ok(report.selectedStrategy.deflatedSharpeProbability >= 0);
  assert.ok(report.selectedStrategy.deflatedSharpeProbability <= 1);
  assert.equal(
    report.selectedStrategy.aboveConfidenceThreshold,
    report.selectedStrategy.deflatedSharpeProbability >= report.sample.confidenceLevel,
  );
});

test('DSR deflates the selected Sharpe more as effective independent trials increase', () => {
  const returns = sampleReturns();
  const selectedSharpe = sampleSharpe(returns);
  const trialSharpes = Array.from({ length: 20 }, (_, index) =>
    selectedSharpe + (index - 10) * 0.025
  );
  const fewerTrials = calculateDeflatedSharpeRatio({
    selectedStrategyReturns: returns,
    trialSharpeEstimates: trialSharpes,
    effectiveIndependentTrialCount: 2,
  });
  const moreTrials = calculateDeflatedSharpeRatio({
    selectedStrategyReturns: returns,
    trialSharpeEstimates: trialSharpes,
    effectiveIndependentTrialCount: 20,
  });

  assert.ok(moreTrials.trialDistribution.expectedMaximumSharpe >
    fewerTrials.trialDistribution.expectedMaximumSharpe);
  assert.ok(moreTrials.selectedStrategy.deflatedSharpeProbability <
    fewerTrials.selectedStrategy.deflatedSharpeProbability);
});

test('DSR exposes insufficient observation and trial counts instead of claiming sufficiency', () => {
  const returns = sampleReturns(12);
  const selectedSharpe = sampleSharpe(returns);
  const report = calculateDeflatedSharpeRatio({
    selectedStrategyReturns: returns,
    trialSharpeEstimates: [selectedSharpe, selectedSharpe + 0.1, selectedSharpe - 0.1],
    effectiveIndependentTrialCount: 3,
    options: { minimumObservationsForSufficiency: 30, minimumTrialsForSufficiency: 10 },
  });
  assert.equal(report.sample.sufficientlySampled, false);
  assert.equal(report.sample.observationCount, 12);
  assert.equal(report.sample.effectiveIndependentTrialCount, 3);
});

test('DSR rejects incomplete trial evidence, invalid return moments and invalid controls', () => {
  const returns = sampleReturns(20);
  const selectedSharpe = sampleSharpe(returns);
  assert.throws(() => calculateDeflatedSharpeRatio({
    selectedStrategyReturns: returns,
    trialSharpeEstimates: [selectedSharpe + 0.2, selectedSharpe + 0.3],
    effectiveIndependentTrialCount: 2,
  }), /must include the selected strategy Sharpe/);

  assert.throws(() => calculateDeflatedSharpeRatio({
    selectedStrategyReturns: [0.01, 0.01, 0.01],
    trialSharpeEstimates: [0, 0.1],
    effectiveIndependentTrialCount: 2,
  }), /non-zero variance/);

  assert.throws(() => calculateDeflatedSharpeRatio({
    selectedStrategyReturns: [0.01, 0.02, Number.NaN],
    trialSharpeEstimates: [0, 0.1],
    effectiveIndependentTrialCount: 2,
  }), /non-finite observation/);

  assert.throws(() => calculateDeflatedSharpeRatio({
    selectedStrategyReturns: returns,
    trialSharpeEstimates: [selectedSharpe],
    effectiveIndependentTrialCount: 1,
  }), /requires between 2 and/);

  assert.throws(() => calculateDeflatedSharpeRatio({
    selectedStrategyReturns: returns,
    trialSharpeEstimates: [selectedSharpe, selectedSharpe + 0.1],
    effectiveIndependentTrialCount: 3,
  }), /effectiveIndependentTrialCount/);

  assert.throws(() => calculateDeflatedSharpeRatio({
    selectedStrategyReturns: returns,
    trialSharpeEstimates: [selectedSharpe, selectedSharpe + 0.1],
    effectiveIndependentTrialCount: 2,
    options: { confidenceLevel: 1 },
  }), /confidenceLevel/);
});
