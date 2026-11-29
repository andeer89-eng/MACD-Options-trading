export interface PboCandidateReturns {
  id: string;
  /** Synchronous per-period net returns, aligned to the same observation grid as every other candidate. */
  returns: number[];
}

export interface ProbabilityBacktestOverfittingReport {
  schemaVersion: 1;
  method: 'COMBINATORIALLY_SYMMETRIC_CROSS_VALIDATION';
  rankingMetric: 'UNANNUALIZED_SHARPE';
  sample: {
    candidateCount: number;
    observationCount: number;
    sliceCount: number;
    observationsPerSlice: number;
    splitCount: number;
    allTrialsIncluded: true;
    observationsSynchronized: true;
    minimumObservationsPerSlice: number;
    candidateCountSufficientForRankResolution: boolean;
    observationsPerSliceSufficient: boolean;
    sufficientlySampled: boolean;
  };
  pbo: number;
  overfitSplitCount: number;
  notOverfitSplitCount: number;
  tieDominatedSplitCount: number;
  tieDominatedSplitFraction: number;
  relativeRankSummary: {
    mean: number;
    q05: number;
    median: number;
    q95: number;
  };
  logitSummary: {
    mean: number;
    q05: number;
    median: number;
    q95: number;
  };
  candidateSelectionCounts: Array<{ candidateId: string; selectedInSampleCount: number }>;
  limitations: string[];
}

interface BlockMoments {
  count: number;
  mean: number;
  m2: number;
}

const MIN_CSCV_SLICES = 4;
const MAX_CSCV_SLICES = 18;
const MAX_CSCV_SPLITS = 50_000;
const MAX_CSCV_CANDIDATES = 100;
const MAX_CSCV_METRIC_EVALUATIONS = 20_000_000;
const DEFAULT_MINIMUM_OBSERVATIONS_PER_SLICE = 10;
const MIN_CANDIDATES_FOR_RANK_RESOLUTION = 10;

function resolveInteger(
  name: string,
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`PBO ${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return resolved;
}

function binomialCoefficient(n: number, k: number): number {
  const steps = Math.min(k, n - k);
  let result = 1;
  for (let index = 1; index <= steps; index++) {
    result = result * (n - steps + index) / index;
  }
  return Math.round(result);
}

function generateCombinations(n: number, k: number): number[][] {
  const combinations: number[][] = [];
  const current: number[] = [];
  const visit = (start: number) => {
    if (current.length === k) {
      combinations.push(current.slice());
      return;
    }
    const required = k - current.length;
    for (let value = start; value <= n - required; value++) {
      current.push(value);
      visit(value + 1);
      current.pop();
    }
  };
  visit(0);
  return combinations;
}

function summarizeBlock(values: number[]): BlockMoments {
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (const value of values) {
    count++;
    const delta = value - mean;
    mean += delta / count;
    const deltaAfter = value - mean;
    m2 += delta * deltaAfter;
  }
  if (!Number.isFinite(mean) || !Number.isFinite(m2)) {
    throw new Error('PBO block returns exceed finite arithmetic bounds.');
  }
  return { count, mean, m2 };
}

function combineBlockMoments(blocks: BlockMoments[], sliceIndexes: number[]): BlockMoments {
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (const sliceIndex of sliceIndexes) {
    const next = blocks[sliceIndex];
    if (count === 0) {
      count = next.count;
      mean = next.mean;
      m2 = next.m2;
      continue;
    }
    const combinedCount = count + next.count;
    const delta = next.mean - mean;
    m2 += next.m2 + delta * delta * count * next.count / combinedCount;
    mean += delta * next.count / combinedCount;
    count = combinedCount;
  }
  return { count, mean, m2 };
}

function sharpeFromMoments(moments: BlockMoments): number {
  if (moments.count < 2) {
    throw new Error('PBO Sharpe estimation requires at least two observations per IS/OOS sample.');
  }
  const variance = moments.m2 / (moments.count - 1);
  if (!Number.isFinite(variance) || variance < 0 || !Number.isFinite(moments.mean)) {
    throw new Error('PBO Sharpe sample moments are invalid.');
  }
  if (variance === 0) {
    if (moments.mean > 0) return Number.POSITIVE_INFINITY;
    if (moments.mean < 0) return Number.NEGATIVE_INFINITY;
    return 0;
  }
  return moments.mean / Math.sqrt(variance);
}

function averageAscendingRank(scores: number[], selectedIndex: number): number {
  const selectedScore = scores[selectedIndex];
  const worseCount = scores.filter(score => score < selectedScore).length;
  const equalCount = scores.filter(score => score === selectedScore).length;
  return worseCount + (equalCount + 1) / 2;
}

function quantile(values: number[], probability: number): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const position = (sorted.length - 1) * probability;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  if (lowerIndex === upperIndex) return sorted[lowerIndex];
  const weight = position - lowerIndex;
  return sorted[lowerIndex] * (1 - weight) + sorted[upperIndex] * weight;
}

/**
 * Estimates probability of backtest overfitting via the CSCV procedure.
 *
 * The complete, synchronous return series for every tried configuration is
 * partitioned into S equal contiguous slices. All C(S, S/2) IS/OOS combinations
 * are evaluated. The in-sample Sharpe winner is ranked among all candidates
 * out-of-sample; PBO is the proportion of splits with a negative rank logit.
 */
export function calculateProbabilityBacktestOverfitting(input: {
  candidates: PboCandidateReturns[];
  sliceCount: number;
  allTrialsIncluded: true;
  observationsSynchronized: true;
  minimumObservationsPerSlice?: number;
}): ProbabilityBacktestOverfittingReport {
  const candidates = input.candidates;
  if (!Array.isArray(candidates) || candidates.length < 2 ||
      candidates.length > MAX_CSCV_CANDIDATES) {
    throw new Error(`PBO requires between 2 and ${MAX_CSCV_CANDIDATES} strategy candidates.`);
  }
  if (input.allTrialsIncluded !== true) {
    throw new Error('PBO requires an explicit attestation that the complete tested candidate library is included.');
  }
  if (input.observationsSynchronized !== true) {
    throw new Error('PBO requires an explicit attestation that candidate return observations are time-synchronized.');
  }
  const sliceCount = resolveInteger(
    'sliceCount',
    input.sliceCount,
    16,
    MIN_CSCV_SLICES,
    MAX_CSCV_SLICES,
  );
  if (sliceCount % 2 !== 0) {
    throw new Error('PBO CSCV sliceCount must be even.');
  }

  const ids = new Set<string>();
  let observationCount = -1;
  for (const candidate of candidates) {
    const id = String(candidate?.id || '').trim();
    if (!id || id.length > 80 || ids.has(id)) {
      throw new Error('PBO candidate IDs must be unique non-empty strings no longer than 80 characters.');
    }
    ids.add(id);
    if (!Array.isArray(candidate.returns) || candidate.returns.length < sliceCount) {
      throw new Error('PBO candidates must provide an equal-length return series with at least one observation per slice.');
    }
    if (observationCount < 0) observationCount = candidate.returns.length;
    if (candidate.returns.length !== observationCount) {
      throw new Error('PBO requires synchronous candidate return series with exactly equal observation counts.');
    }
    if (candidate.returns.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`PBO candidate ${id} contains a non-finite return observation.`);
    }
  }
  if (observationCount % sliceCount !== 0) {
    throw new Error('PBO observation count must divide evenly into the requested number of contiguous slices.');
  }

  const observationsPerSlice = observationCount / sliceCount;
  const minimumObservationsPerSlice = resolveInteger(
    'minimumObservationsPerSlice',
    input.minimumObservationsPerSlice,
    DEFAULT_MINIMUM_OBSERVATIONS_PER_SLICE,
    1,
    observationCount,
  );
  const splitCount = binomialCoefficient(sliceCount, sliceCount / 2);
  if (splitCount > MAX_CSCV_SPLITS ||
      splitCount * candidates.length * sliceCount * 2 > MAX_CSCV_METRIC_EVALUATIONS) {
    throw new Error('PBO CSCV combination count exceeds the supported computation limit.');
  }

  // Precompute stable moments for every candidate in every contiguous slice.
  const blockMoments = candidates.map(candidate => {
    const blocks: BlockMoments[] = [];
    for (let slice = 0; slice < sliceCount; slice++) {
      const start = slice * observationsPerSlice;
      blocks.push(summarizeBlock(candidate.returns.slice(start, start + observationsPerSlice)));
    }
    return blocks;
  });

  const inSampleCombinations = generateCombinations(sliceCount, sliceCount / 2);
  const allSlices = Array.from({ length: sliceCount }, (_, index) => index);
  const logits: number[] = [];
  const relativeRanks: number[] = [];
  const candidateSelectionCounts = candidates.map(candidate => ({
    candidateId: candidate.id,
    selectedInSampleCount: 0,
  }));
  let overfitSplitCount = 0;
  let tieDominatedSplitCount = 0;

  for (const inSampleSlices of inSampleCombinations) {
    const inSampleSet = new Set(inSampleSlices);
    const outOfSampleSlices = allSlices.filter(index => !inSampleSet.has(index));
    const inSampleSharpes: number[] = [];
    const outOfSampleSharpes: number[] = [];

    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
      inSampleSharpes.push(sharpeFromMoments(
        combineBlockMoments(blockMoments[candidateIndex], inSampleSlices)
      ));
      outOfSampleSharpes.push(sharpeFromMoments(
        combineBlockMoments(blockMoments[candidateIndex], outOfSampleSlices)
      ));
    }

    // Stable tie-break: the earliest candidate in the supplied, fully declared
    // trial library wins an exact in-sample Sharpe tie.
    let selectedIndex = 0;
    for (let index = 1; index < inSampleSharpes.length; index++) {
      if (inSampleSharpes[index] > inSampleSharpes[selectedIndex]) selectedIndex = index;
    }
    candidateSelectionCounts[selectedIndex].selectedInSampleCount++;

    const selectedOosScore = outOfSampleSharpes[selectedIndex];
    const equalOosCount = outOfSampleSharpes.filter(score => score === selectedOosScore).length;
    if (equalOosCount > 1) tieDominatedSplitCount++;

    const selectedOosRank = averageAscendingRank(outOfSampleSharpes, selectedIndex);
    const relativeRank = selectedOosRank / (candidates.length + 1);
    const logit = Math.log(relativeRank / (1 - relativeRank));
    relativeRanks.push(relativeRank);
    logits.push(logit);
    if (logit < 0) overfitSplitCount++;
  }

  const mean = (values: number[]) =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  const pbo = overfitSplitCount / splitCount;
  return {
    schemaVersion: 1,
    method: 'COMBINATORIALLY_SYMMETRIC_CROSS_VALIDATION',
    rankingMetric: 'UNANNUALIZED_SHARPE',
    sample: {
      candidateCount: candidates.length,
      observationCount,
      sliceCount,
      observationsPerSlice,
      splitCount,
      allTrialsIncluded: true,
      observationsSynchronized: true,
      minimumObservationsPerSlice,
      candidateCountSufficientForRankResolution: candidates.length >= MIN_CANDIDATES_FOR_RANK_RESOLUTION,
      observationsPerSliceSufficient: observationsPerSlice >= minimumObservationsPerSlice,
      sufficientlySampled: candidates.length >= MIN_CANDIDATES_FOR_RANK_RESOLUTION &&
        observationsPerSlice >= minimumObservationsPerSlice,
    },
    pbo,
    overfitSplitCount,
    notOverfitSplitCount: splitCount - overfitSplitCount,
    tieDominatedSplitCount,
    tieDominatedSplitFraction: tieDominatedSplitCount / splitCount,
    relativeRankSummary: {
      mean: mean(relativeRanks),
      q05: quantile(relativeRanks, 0.05),
      median: quantile(relativeRanks, 0.5),
      q95: quantile(relativeRanks, 0.95),
    },
    logitSummary: {
      mean: mean(logits),
      q05: quantile(logits, 0.05),
      median: quantile(logits, 0.5),
      q95: quantile(logits, 0.95),
    },
    candidateSelectionCounts,
    limitations: [
      'The CSCV estimate is conditional on the complete candidate library supplied by the researcher; omitted unsuccessful trials can bias PBO downward.',
      'Candidate return observations must be synchronous and aligned to the same timestamps; this is attested by the caller and cannot be inferred from numeric arrays.',
      'The method partitions a historical performance matrix into symmetric combinations; it is not a chronological rolling deployment simulation and does not replace the frozen-OOS walk-forward evaluator.',
      'Sharpe is calculated at the native return frequency with sample standard deviation; no annualization or risk-free-rate subtraction is applied.',
      'Small candidate libraries have coarse OOS rank resolution; the report flags fewer than ten candidates rather than silently presenting the rank grid as granular.',
      'Each CSCV split uses equal contiguous slices and recombines selected slices in original order; long-range nonstationarity or regime changes may still affect interpretation.',
      'PBO assesses the selection process over the supplied library; it does not guarantee future profitability, correct data leakage inside each candidate, or replace DSR and independent OOS validation.',
    ],
  };
}
