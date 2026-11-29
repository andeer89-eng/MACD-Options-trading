import type { BacktestResult } from './backtestEngine.ts';

export interface TradeSequenceRobustnessOptions {
  iterations?: number;
  randomSeed?: number;
  blockLength?: number;
  minimumTradesForSufficiency?: number;
  equityThresholdPct?: number;
}

export interface ResamplingDistributionSummary {
  iterations: number;
  meanNetPnl: number;
  q05NetPnl: number;
  medianNetPnl: number;
  q95NetPnl: number;
  probabilityOfLoss: number;
  probabilityEquityFallsBelowThreshold: number;
  medianMaxDrawdownPct: number;
  q95MaxDrawdownPct: number;
}

export interface SequencePermutationSummary {
  iterations: number;
  terminalNetPnl: number;
  meanMaxDrawdownPct: number;
  medianMaxDrawdownPct: number;
  q95MaxDrawdownPct: number;
  probabilityEquityFallsBelowThreshold: number;
}

export interface TradeSequenceRobustnessReport {
  schemaVersion: 1;
  method: 'IID_TRADE_BOOTSTRAP_CIRCULAR_BLOCK_BOOTSTRAP_AND_SEQUENCE_PERMUTATION';
  sample: {
    closedTradeCount: number;
    totalHistoricalNetPnl: number;
    initialBalance: number;
    minimumTradesForSufficiency: number;
    sufficientlySampled: boolean;
    randomSeed: number;
    iterations: number;
    blockLength: number;
    equityThresholdPct: number;
    equityThreshold: number;
  };
  tradeBootstrap: ResamplingDistributionSummary;
  blockBootstrap: ResamplingDistributionSummary;
  sequencePermutation: SequencePermutationSummary;
  limitations: string[];
}

interface PathMetrics {
  netPnl: number;
  maxDrawdownPct: number;
  breachedEquityThreshold: boolean;
}

const DEFAULT_ITERATIONS = 1_000;
const MIN_ITERATIONS = 100;
const MAX_ITERATIONS = 20_000;
const MAX_TRADE_COUNT = 10_000;
const MAX_RESAMPLING_WORK = 20_000_000;


function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function resolveInteger(
  name: string,
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`Trade-sequence robustness ${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return resolved;
}

function quantile(values: number[], probability: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const position = (sorted.length - 1) * probability;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  if (lowerIndex === upperIndex) return sorted[lowerIndex];
  const weight = position - lowerIndex;
  return sorted[lowerIndex] * (1 - weight) + sorted[upperIndex] * weight;
}

function summarizePath(
  netPnls: number[],
  initialBalance: number,
  equityThreshold: number,
): PathMetrics {
  let equity = initialBalance;
  let peakEquity = initialBalance;
  let maxDrawdownPct = 0;
  let breachedEquityThreshold = false;
  for (const netPnl of netPnls) {
    equity += netPnl;
    if (equity <= equityThreshold) breachedEquityThreshold = true;
    peakEquity = Math.max(peakEquity, equity);
    const drawdownPct = peakEquity > 0
      ? ((peakEquity - equity) / peakEquity) * 100
      : 100;
    maxDrawdownPct = Math.max(maxDrawdownPct, drawdownPct);
  }
  return {
    netPnl: equity - initialBalance,
    maxDrawdownPct,
    breachedEquityThreshold,
  };
}

function summarizeResampledPaths(
  paths: PathMetrics[],
): ResamplingDistributionSummary {
  const netPnls = paths.map(path => path.netPnl);
  const drawdowns = paths.map(path => path.maxDrawdownPct);
  return {
    iterations: paths.length,
    meanNetPnl: Number((netPnls.reduce((sum, value) => sum + value, 0) / paths.length).toFixed(2)),
    q05NetPnl: Number(quantile(netPnls, 0.05).toFixed(2)),
    medianNetPnl: Number(quantile(netPnls, 0.5).toFixed(2)),
    q95NetPnl: Number(quantile(netPnls, 0.95).toFixed(2)),
    probabilityOfLoss: paths.filter(path => path.netPnl < 0).length / paths.length,
    probabilityEquityFallsBelowThreshold:
      paths.filter(path => path.breachedEquityThreshold).length / paths.length,
    medianMaxDrawdownPct: Number(quantile(drawdowns, 0.5).toFixed(4)),
    q95MaxDrawdownPct: Number(quantile(drawdowns, 0.95).toFixed(4)),
  };
}

function sampleIidTradePath(
  tradePnls: number[],
  random: () => number,
): number[] {
  return Array.from({ length: tradePnls.length }, () =>
    tradePnls[Math.floor(random() * tradePnls.length)]
  );
}

/** Circular moving-block sampling keeps adjacent trade outcomes in short local blocks. */
function sampleCircularBlockPath(
  tradePnls: number[],
  blockLength: number,
  random: () => number,
): number[] {
  const result: number[] = [];
  while (result.length < tradePnls.length) {
    const start = Math.floor(random() * tradePnls.length);
    for (let offset = 0; offset < blockLength && result.length < tradePnls.length; offset++) {
      result.push(tradePnls[(start + offset) % tradePnls.length]);
    }
  }
  return result;
}

function shuffleTradeSequence(
  tradePnls: number[],
  random: () => number,
): number[] {
  const shuffled = tradePnls.slice();
  for (let index = shuffled.length - 1; index > 0; index--) {
    const swapIndex = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

/**
 * Runs deterministic resampling diagnostics on a single strategy's closed-trade
 * net P&L series. This does not claim DSR/PBO significance or a portfolio-level
 * risk estimate; it measures outcome dispersion and path/order sensitivity.
 */
export function runTradeSequenceRobustness(input: {
  closedTradeNetPnls: number[];
  initialBalance: number;
  options?: TradeSequenceRobustnessOptions;
}): TradeSequenceRobustnessReport {
  const tradePnls = input.closedTradeNetPnls;
  if (!Array.isArray(tradePnls) || tradePnls.length < 1 || tradePnls.length > MAX_TRADE_COUNT) {
    throw new Error(`Trade-sequence robustness requires between 1 and ${MAX_TRADE_COUNT} closed-trade P&L observations.`);
  }
  if (tradePnls.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new Error('Trade-sequence robustness input contains a non-finite P&L observation.');
  }
  if (!Number.isFinite(input.initialBalance) || input.initialBalance <= 0) {
    throw new Error('Trade-sequence robustness initialBalance must be a positive finite number.');
  }

  const options = input.options || {};
  const iterations = resolveInteger(
    'iterations',
    options.iterations,
    DEFAULT_ITERATIONS,
    MIN_ITERATIONS,
    MAX_ITERATIONS,
  );
  if (iterations * tradePnls.length > MAX_RESAMPLING_WORK) {
    throw new Error('Trade-sequence robustness iteration/trade product exceeds the supported computation limit.');
  }
  const randomSeed = resolveInteger(
    'randomSeed',
    options.randomSeed,
    20_261_129,
    0,
    4_294_967_295,
  );
  const blockLength = resolveInteger(
    'blockLength',
    options.blockLength,
    Math.min(5, tradePnls.length),
    1,
    tradePnls.length,
  );
  const minimumTradesForSufficiency = resolveInteger(
    'minimumTradesForSufficiency',
    options.minimumTradesForSufficiency,
    30,
    1,
    MAX_TRADE_COUNT,
  );
  const equityThresholdPct = options.equityThresholdPct ?? 50;
  if (!Number.isFinite(equityThresholdPct) || equityThresholdPct < 0 || equityThresholdPct > 100) {
    throw new Error('Trade-sequence robustness equityThresholdPct must be between 0 and 100.');
  }

  const equityThreshold = input.initialBalance * (equityThresholdPct / 100);
  const totalHistoricalNetPnl = tradePnls.reduce((sum, value) => sum + value, 0);
  const sumOfAbsoluteTradePnls = tradePnls.reduce((sum, value) => sum + Math.abs(value), 0);
  if (!Number.isFinite(equityThreshold) ||
      !Number.isFinite(totalHistoricalNetPnl) ||
      !Number.isFinite(sumOfAbsoluteTradePnls) ||
      !Number.isFinite(input.initialBalance + sumOfAbsoluteTradePnls)) {
    throw new Error('Trade-sequence robustness inputs exceed finite arithmetic bounds.');
  }
  const random = createSeededRandom(randomSeed);
  const tradeBootstrapPaths: PathMetrics[] = [];
  const blockBootstrapPaths: PathMetrics[] = [];
  const permutationPaths: PathMetrics[] = [];

  for (let iteration = 0; iteration < iterations; iteration++) {
    tradeBootstrapPaths.push(summarizePath(
      sampleIidTradePath(tradePnls, random),
      input.initialBalance,
      equityThreshold,
    ));
    blockBootstrapPaths.push(summarizePath(
      sampleCircularBlockPath(tradePnls, blockLength, random),
      input.initialBalance,
      equityThreshold,
    ));
    permutationPaths.push(summarizePath(
      shuffleTradeSequence(tradePnls, random),
      input.initialBalance,
      equityThreshold,
    ));
  }

  const permutationDrawdowns = permutationPaths.map(path => path.maxDrawdownPct);
  return {
    schemaVersion: 1,
    method: 'IID_TRADE_BOOTSTRAP_CIRCULAR_BLOCK_BOOTSTRAP_AND_SEQUENCE_PERMUTATION',
    sample: {
      closedTradeCount: tradePnls.length,
      totalHistoricalNetPnl: Number(totalHistoricalNetPnl.toFixed(2)),
      initialBalance: input.initialBalance,
      minimumTradesForSufficiency,
      sufficientlySampled: tradePnls.length >= minimumTradesForSufficiency,
      randomSeed,
      iterations,
      blockLength,
      equityThresholdPct,
      equityThreshold: Number(equityThreshold.toFixed(2)),
    },
    tradeBootstrap: summarizeResampledPaths(tradeBootstrapPaths),
    blockBootstrap: summarizeResampledPaths(blockBootstrapPaths),
    sequencePermutation: {
      iterations,
      terminalNetPnl: Number(totalHistoricalNetPnl.toFixed(2)),
      meanMaxDrawdownPct: Number((
        permutationDrawdowns.reduce((sum, value) => sum + value, 0) / iterations
      ).toFixed(4)),
      medianMaxDrawdownPct: Number(quantile(permutationDrawdowns, 0.5).toFixed(4)),
      q95MaxDrawdownPct: Number(quantile(permutationDrawdowns, 0.95).toFixed(4)),
      probabilityEquityFallsBelowThreshold:
        permutationPaths.filter(path => path.breachedEquityThreshold).length / iterations,
    },
    limitations: [
      'IID and circular block bootstrap resample one strategy trade-P&L series; they do not model simultaneous cross-asset or cross-strategy dependence.',
      'Sequence permutation keeps the original trade set and total P&L fixed; it measures path-dependent drawdown and threshold-breach sensitivity, not expectancy uncertainty.',
      'The equity threshold is an explicit user-defined fraction of initialBalance, not a broker liquidation or contractual risk rule.',
      'Closed-trade P&L is treated as the observation unit. Holding periods, overlapping positions, intratrade mark-to-market excursions, capital utilization and changing position sizes are not reconstructed.',
      'A sufficiently sampled flag is only a minimum-count gate. It does not certify statistical significance or replace DSR, PBO, purged/embargoed validation or regime analysis.',
      'Option-specific tail risk, early exercise, assignment, settlement, Greeks and adjusted deliverables require a separate options research model.',
    ],
  };
}


/**
 * Convenience adapter for the existing STOCK backtest result contract.
 * Open end-of-window positions are deliberately excluded; only closed trades
 * contribute observations to the resampling distribution.
 */
export function runBacktestTradeSequenceRobustness(input: {
  backtestResult: Pick<BacktestResult, 'config' | 'trades'>;
  options?: TradeSequenceRobustnessOptions;
}): TradeSequenceRobustnessReport {
  const closedTradeNetPnls = input.backtestResult.trades
    .filter(trade => trade.status !== 'open')
    .map(trade => trade.netPnl);
  return runTradeSequenceRobustness({
    closedTradeNetPnls,
    initialBalance: input.backtestResult.config.initialBalance,
    options: input.options,
  });
}
