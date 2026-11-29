import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateProbabilityBacktestOverfitting } from './probabilityBacktestOverfitting.ts';

function createPboCandidates() {
  return [
    { id: 'early-winner', returns: [0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5, -0.5] },
    { id: 'late-winner', returns: [-0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, 0.5] },
  ];
}

test('CSCV enumerates every symmetric IS/OOS combination and detects a deliberately overfit winner', () => {
  const report = calculateProbabilityBacktestOverfitting({
    candidates: createPboCandidates(),
    sliceCount: 4,
    allTrialsIncluded: true,
    observationsSynchronized: true,
    minimumObservationsPerSlice: 2,
  });

  assert.equal(report.method, 'COMBINATORIALLY_SYMMETRIC_CROSS_VALIDATION');
  assert.equal(report.sample.candidateCount, 2);
  assert.equal(report.sample.observationCount, 8);
  assert.equal(report.sample.sliceCount, 4);
  assert.equal(report.sample.observationsPerSlice, 2);
  assert.equal(report.sample.splitCount, 6);
  assert.equal(report.sample.allTrialsIncluded, true);
  assert.equal(report.sample.observationsSynchronized, true);
  assert.equal(report.sample.sufficientlySampled, false);
  assert.equal(report.overfitSplitCount, 2);
  assert.equal(report.notOverfitSplitCount, 4);
  assert.ok(Math.abs(report.pbo - 1 / 3) < 1e-12);
  assert.equal(report.candidateSelectionCounts.reduce((sum, item) => sum + item.selectedInSampleCount, 0), 6);
  assert.ok(report.relativeRankSummary.q05 >= 1 / 3);
  assert.ok(report.relativeRankSummary.q95 <= 2 / 3);
  assert.ok(Number.isFinite(report.logitSummary.mean));
});

test('CSCV treats fully tied candidate performance as median-ranked and reports tie-dominated splits', () => {
  const sameReturns = [0.01, -0.01, 0.02, -0.02, 0.03, -0.03, 0.04, -0.04];
  const report = calculateProbabilityBacktestOverfitting({
    candidates: [
      { id: 'candidate-a', returns: sameReturns },
      { id: 'candidate-b', returns: sameReturns.slice() },
      { id: 'candidate-c', returns: sameReturns.slice() },
    ],
    sliceCount: 4,
    allTrialsIncluded: true,
    observationsSynchronized: true,
    minimumObservationsPerSlice: 2,
  });
  assert.equal(report.pbo, 0);
  assert.equal(report.overfitSplitCount, 0);
  assert.equal(report.tieDominatedSplitCount, 6);
  assert.equal(report.tieDominatedSplitFraction, 1);
  assert.equal(report.relativeRankSummary.median, 0.5);
  assert.equal(report.logitSummary.median, 0);
});

test('CSCV reports adequate candidate rank granularity and observation density separately', () => {
  const candidates = Array.from({ length: 10 }, (_, candidateIndex) => ({
    id: `candidate-${candidateIndex}`,
    returns: Array.from({ length: 80 }, (_, timeIndex) =>
      0.0005 * (candidateIndex + 1) + Math.sin((timeIndex + 1) * (candidateIndex + 2)) * 0.01
    ),
  }));
  const report = calculateProbabilityBacktestOverfitting({
    candidates,
    sliceCount: 8,
    allTrialsIncluded: true,
    observationsSynchronized: true,
  });
  assert.equal(report.sample.splitCount, 70);
  assert.equal(report.sample.candidateCountSufficientForRankResolution, true);
  assert.equal(report.sample.observationsPerSlice, 10);
  assert.equal(report.sample.observationsPerSliceSufficient, true);
  assert.equal(report.sample.sufficientlySampled, true);
  assert.ok(report.pbo >= 0 && report.pbo <= 1);
});

test('CSCV marks thin slices insufficient while still returning the diagnostic', () => {
  const returns = [0.01, -0.01, 0.02, -0.02, 0.03, -0.03, 0.04, -0.04];
  const report = calculateProbabilityBacktestOverfitting({
    candidates: [
      { id: 'a', returns },
      { id: 'b', returns: returns.slice().reverse() },
    ],
    sliceCount: 4,
    allTrialsIncluded: true,
    observationsSynchronized: true,
  });
  assert.equal(report.sample.observationsPerSlice, 2);
  assert.equal(report.sample.minimumObservationsPerSlice, 10);
  assert.equal(report.sample.observationsPerSliceSufficient, false);
  assert.equal(report.sample.sufficientlySampled, false);
  assert.equal(report.sample.splitCount, 6);
});

test('CSCV rejects incomplete trial libraries, unsynchronized data and malformed candidate grids', () => {
  const candidates = createPboCandidates();
  assert.throws(() => calculateProbabilityBacktestOverfitting({
    candidates,
    sliceCount: 4,
    allTrialsIncluded: false as unknown as true,
    observationsSynchronized: true,
  }), /complete tested candidate library/);

  assert.throws(() => calculateProbabilityBacktestOverfitting({
    candidates,
    sliceCount: 4,
    allTrialsIncluded: true,
    observationsSynchronized: false as unknown as true,
  }), /time-synchronized/);

  assert.throws(() => calculateProbabilityBacktestOverfitting({
    candidates,
    sliceCount: 5,
    allTrialsIncluded: true,
    observationsSynchronized: true,
  }), /must be even/);

  assert.throws(() => calculateProbabilityBacktestOverfitting({
    candidates: [
      { id: 'a', returns: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] },
      { id: 'b', returns: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7] },
    ],
    sliceCount: 4,
    allTrialsIncluded: true,
    observationsSynchronized: true,
  }), /exactly equal observation counts/);

  assert.throws(() => calculateProbabilityBacktestOverfitting({
    candidates: [
      { id: 'a', returns: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] },
      { id: 'a', returns: [0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1] },
    ],
    sliceCount: 4,
    allTrialsIncluded: true,
    observationsSynchronized: true,
  }), /unique non-empty strings/);

  assert.throws(() => calculateProbabilityBacktestOverfitting({
    candidates,
    sliceCount: 4,
    allTrialsIncluded: true,
    observationsSynchronized: true,
    minimumObservationsPerSlice: 100,
  }), /minimumObservationsPerSlice/);
});

test('CSCV rejects computations above the bounded combination budget', () => {
  const candidates = Array.from({ length: 100 }, (_, index) => ({
    id: `candidate-${index}`,
    returns: Array.from({ length: 180 }, (_, observation) => Math.sin((index + 1) * observation) * 0.01),
  }));
  assert.throws(() => calculateProbabilityBacktestOverfitting({
    candidates,
    sliceCount: 18,
    allTrialsIncluded: true,
    observationsSynchronized: true,
    minimumObservationsPerSlice: 1,
  }), /computation limit/);
});
