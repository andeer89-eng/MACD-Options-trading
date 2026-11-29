export interface DeflatedSharpeRatioOptions {
  /** Minimum return observations for the report's sufficiency flag. */
  minimumObservationsForSufficiency?: number;
  /** Minimum effective independent trials for the report's sufficiency flag. */
  minimumTrialsForSufficiency?: number;
  /** Confidence level used only for the descriptive aboveThreshold flag. */
  confidenceLevel?: number;
}

export interface DeflatedSharpeRatioReport {
  schemaVersion: 1;
  method: 'BAILEY_LOPEZ_DE_PRADO_DEFLATED_SHARPE_RATIO';
  sample: {
    observationCount: number;
    minimumObservationsForSufficiency: number;
    trialSharpeCount: number;
    effectiveIndependentTrialCount: number;
    minimumTrialsForSufficiency: number;
    sufficientlySampled: boolean;
    confidenceLevel: number;
  };
  returnMoments: {
    mean: number;
    sampleStandardDeviation: number;
    skewness: number;
    kurtosis: number;
    kurtosisConvention: 'NON_EXCESS_NORMAL_EQUALS_3';
  };
  trialDistribution: {
    meanSharpe: number;
    sampleStandardDeviationSharpe: number;
    expectedMaximumSharpe: number;
  };
  selectedStrategy: {
    observedSharpe: number;
    varianceAdjustment: number;
    deflatedSharpeProbability: number;
    aboveConfidenceThreshold: boolean;
  };
  assumptions: string[];
  limitations: string[];
}

const EULER_MASCHERONI = 0.5772156649015329;
const EULER_NUMBER = Math.E;
const MAX_RETURN_OBSERVATIONS = 1_000_000;
const MAX_TRIAL_SHARPE_ESTIMATES = 100_000;

function resolveInteger(
  name: string,
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`Deflated Sharpe Ratio ${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return resolved;
}

/** Acklam's rational approximation to the inverse standard-normal CDF. */
export function inverseStandardNormalCdf(probability: number): number {
  if (!Number.isFinite(probability) || probability <= 0 || probability >= 1) {
    throw new Error('Inverse normal CDF probability must be strictly between zero and one.');
  }
  const a = [
    -3.969683028665376e+01,
    2.209460984245205e+02,
    -2.759285104469687e+02,
    1.383577518672690e+02,
    -3.066479806614716e+01,
    2.506628277459239e+00,
  ];
  const b = [
    -5.447609879822406e+01,
    1.615858368580409e+02,
    -1.556989798598866e+02,
    6.680131188771972e+01,
    -1.328068155288572e+01,
  ];
  const c = [
    -7.784894002430293e-03,
    -3.223964580411365e-01,
    -2.400758277161838e+00,
    -2.549732539343734e+00,
    4.374664141464968e+00,
    2.938163982698783e+00,
  ];
  const d = [
    7.784695709041462e-03,
    3.224671290700398e-01,
    2.445134137142996e+00,
    3.754408661907416e+00,
  ];
  const low = 0.02425;
  const high = 1 - low;

  if (probability < low) {
    const q = Math.sqrt(-2 * Math.log(probability));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (probability > high) {
    const q = Math.sqrt(-2 * Math.log(1 - probability));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }

  const q = probability - 0.5;
  const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** Abramowitz-Stegun style error-function approximation for the normal CDF. */
export function standardNormalCdf(value: number): number {
  if (Number.isNaN(value)) return Number.NaN;
  if (value >= 8) return 1;
  if (value <= -8) return 0;
  const sign = value < 0 ? -1 : 1;
  const x = Math.abs(value) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t -
    0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

function calculateReturnMoments(returns: number[]) {
  const count = returns.length;
  const mean = returns.reduce((sum, value) => sum + value, 0) / count;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const value of returns) {
    const delta = value - mean;
    const squared = delta * delta;
    m2 += squared;
    m3 += squared * delta;
    m4 += squared * squared;
  }
  const populationVariance = m2 / count;
  const sampleVariance = m2 / (count - 1);
  if (!Number.isFinite(mean) || !Number.isFinite(populationVariance) ||
      !Number.isFinite(sampleVariance) || populationVariance <= 0 || sampleVariance <= 0) {
    throw new Error('Deflated Sharpe Ratio requires finite returns with non-zero variance.');
  }
  const skewness = (m3 / count) / Math.pow(populationVariance, 1.5);
  const kurtosis = (m4 / count) / (populationVariance * populationVariance);
  const sampleStandardDeviation = Math.sqrt(sampleVariance);
  if (!Number.isFinite(skewness) || !Number.isFinite(kurtosis) ||
      !Number.isFinite(sampleStandardDeviation)) {
    throw new Error('Deflated Sharpe Ratio return moments exceed finite arithmetic bounds.');
  }
  return {
    mean,
    sampleStandardDeviation,
    skewness,
    kurtosis,
    observedSharpe: mean / sampleStandardDeviation,
  };
}

function calculateTrialSharpeDistribution(trialSharpes: number[]) {
  const count = trialSharpes.length;
  const meanSharpe = trialSharpes.reduce((sum, value) => sum + value, 0) / count;
  const variance = trialSharpes.reduce((sum, value) => sum + (value - meanSharpe) ** 2, 0) /
    (count - 1);
  if (!Number.isFinite(meanSharpe) || !Number.isFinite(variance) || variance < 0) {
    throw new Error('Deflated Sharpe Ratio trial Sharpe distribution exceeds finite arithmetic bounds.');
  }
  return {
    meanSharpe,
    sampleStandardDeviationSharpe: Math.sqrt(variance),
  };
}

/**
 * Computes the Deflated Sharpe Ratio for a selected strategy.
 *
 * The trialSharpeEstimates input must include the complete tested strategy
 * library. effectiveIndependentTrialCount is supplied separately because
 * correlated parameter trials are not equivalent to independent tests.
 * Returns are interpreted at their native frequency; no annualization occurs.
 */
export function calculateDeflatedSharpeRatio(input: {
  selectedStrategyReturns: number[];
  trialSharpeEstimates: number[];
  effectiveIndependentTrialCount: number;
  options?: DeflatedSharpeRatioOptions;
}): DeflatedSharpeRatioReport {
  const returns = input.selectedStrategyReturns;
  const trialSharpes = input.trialSharpeEstimates;
  if (!Array.isArray(returns) || returns.length < 3 || returns.length > MAX_RETURN_OBSERVATIONS) {
    throw new Error(`Deflated Sharpe Ratio requires between 3 and ${MAX_RETURN_OBSERVATIONS} return observations.`);
  }
  if (returns.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new Error('Deflated Sharpe Ratio returns contain a non-finite observation.');
  }
  if (!Array.isArray(trialSharpes) || trialSharpes.length < 2 ||
      trialSharpes.length > MAX_TRIAL_SHARPE_ESTIMATES) {
    throw new Error(`Deflated Sharpe Ratio requires between 2 and ${MAX_TRIAL_SHARPE_ESTIMATES} trial Sharpe estimates.`);
  }
  if (trialSharpes.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new Error('Deflated Sharpe Ratio trial estimates contain a non-finite Sharpe value.');
  }
  const effectiveIndependentTrialCount = input.effectiveIndependentTrialCount;
  if (!Number.isInteger(effectiveIndependentTrialCount) ||
      effectiveIndependentTrialCount < 2 ||
      effectiveIndependentTrialCount > trialSharpes.length) {
    throw new Error('Deflated Sharpe Ratio effectiveIndependentTrialCount must be an integer from two through the reported trial count.');
  }

  const options = input.options || {};
  const minimumObservationsForSufficiency = resolveInteger(
    'minimumObservationsForSufficiency',
    options.minimumObservationsForSufficiency,
    30,
    3,
    MAX_RETURN_OBSERVATIONS,
  );
  const minimumTrialsForSufficiency = resolveInteger(
    'minimumTrialsForSufficiency',
    options.minimumTrialsForSufficiency,
    10,
    2,
    MAX_TRIAL_SHARPE_ESTIMATES,
  );
  const confidenceLevel = options.confidenceLevel ?? 0.95;
  if (!Number.isFinite(confidenceLevel) || confidenceLevel <= 0.5 || confidenceLevel >= 1) {
    throw new Error('Deflated Sharpe Ratio confidenceLevel must be greater than 0.5 and less than 1.');
  }

  const moments = calculateReturnMoments(returns);
  const trialDistribution = calculateTrialSharpeDistribution(trialSharpes);
  const selectedSharpePresent = trialSharpes.some(value =>
    Math.abs(value - moments.observedSharpe) <= 1e-6 * Math.max(1, Math.abs(moments.observedSharpe))
  );
  if (!selectedSharpePresent) {
    throw new Error('Deflated Sharpe Ratio trial estimates must include the selected strategy Sharpe.');
  }

  const n = effectiveIndependentTrialCount;
  const extremeValueAdjustment =
    (1 - EULER_MASCHERONI) * inverseStandardNormalCdf(1 - 1 / n) +
    EULER_MASCHERONI * inverseStandardNormalCdf(1 - 1 / (n * EULER_NUMBER));
  const expectedMaximumSharpe = trialDistribution.meanSharpe +
    trialDistribution.sampleStandardDeviationSharpe * extremeValueAdjustment;
  const varianceAdjustment = 1 -
    moments.skewness * moments.observedSharpe +
    ((moments.kurtosis - 1) / 4) * moments.observedSharpe ** 2;
  if (!Number.isFinite(expectedMaximumSharpe) || !Number.isFinite(varianceAdjustment) ||
      varianceAdjustment <= 0) {
    throw new Error('Deflated Sharpe Ratio produced an invalid expected-maximum Sharpe or non-positive variance adjustment.');
  }

  const zScore = (
    (moments.observedSharpe - expectedMaximumSharpe) * Math.sqrt(returns.length - 1)
  ) / Math.sqrt(varianceAdjustment);
  const deflatedSharpeProbability = standardNormalCdf(zScore);
  if (!Number.isFinite(deflatedSharpeProbability)) {
    throw new Error('Deflated Sharpe Ratio probability could not be calculated.');
  }

  return {
    schemaVersion: 1,
    method: 'BAILEY_LOPEZ_DE_PRADO_DEFLATED_SHARPE_RATIO',
    sample: {
      observationCount: returns.length,
      minimumObservationsForSufficiency,
      trialSharpeCount: trialSharpes.length,
      effectiveIndependentTrialCount,
      minimumTrialsForSufficiency,
      sufficientlySampled: returns.length >= minimumObservationsForSufficiency &&
        effectiveIndependentTrialCount >= minimumTrialsForSufficiency,
      confidenceLevel,
    },
    returnMoments: {
      mean: moments.mean,
      sampleStandardDeviation: moments.sampleStandardDeviation,
      skewness: moments.skewness,
      kurtosis: moments.kurtosis,
      kurtosisConvention: 'NON_EXCESS_NORMAL_EQUALS_3',
    },
    trialDistribution: {
      meanSharpe: trialDistribution.meanSharpe,
      sampleStandardDeviationSharpe: trialDistribution.sampleStandardDeviationSharpe,
      expectedMaximumSharpe,
    },
    selectedStrategy: {
      observedSharpe: moments.observedSharpe,
      varianceAdjustment,
      deflatedSharpeProbability,
      aboveConfidenceThreshold: deflatedSharpeProbability >= confidenceLevel,
    },
    assumptions: [
      'The trial Sharpe estimates are treated as draws from one approximately Normal strategy-class distribution.',
      'effectiveIndependentTrialCount is the number of effectively independent trials, not automatically the raw parameter-grid size.',
      'The supplied trial Sharpe list must represent the complete search, including unsuccessful configurations, and must use the same return frequency and Sharpe convention.',
      'The Sharpe and moment calculations use the returns native observation frequency; no annualization or risk-free-rate subtraction is applied internally.',
      'Kurtosis uses the non-excess convention, where a Normal distribution has kurtosis equal to three.',
    ],
    limitations: [
      'The effective number of independent trials is a researcher-supplied estimate; dependency among parameter trials is not inferred by this function.',
      'The Normal extreme-value approximation is intended for multiple trials and can be imprecise for small or highly dependent trial libraries.',
      'The DSR probability is not a forecast of future returns and is not, by itself, a strategy promotion or trading authorization gate.',
      'Serial dependence in returns, overlapping positions, regime shifts and data snooping outside the declared trial library require separate treatment.',
    ],
  };
}
