import {
  runBacktest,
  type BacktestConfig,
  type BacktestStrategyMode,
  type SimulatedTrade,
} from './backtestEngine.ts';
import type { Candle } from './trullasStrategy.ts';

export interface WalkForwardIndexWindow {
  /** Inclusive, zero-based candle index. */
  startIndex: number;
  /** Inclusive, zero-based candle index. */
  endIndex: number;
}

export interface WalkForwardFold {
  train: WalkForwardIndexWindow;
  validation: WalkForwardIndexWindow;
  outOfSample: WalkForwardIndexWindow;
  /** Bars deliberately left unused between each selection window; must cover the strategy's 45-bar maximum hold. */
  embargoBars: number;
}

export interface WalkForwardCandidateParameters {
  strategyMode?: BacktestStrategyMode;
  targetMode?: BacktestConfig['targetMode'];
  minQualityScore?: number;
  rsiFilter?: BacktestConfig['rsiFilter'];
}

export interface WalkForwardCandidate {
  id: string;
  parameters: WalkForwardCandidateParameters;
}

export interface WalkForwardWindowSummary {
  closedTradeCount: number;
  openTradeCount: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  grossProfit: number;
  grossLoss: number;
  netPnl: number;
  netReturnPct: number;
  profitFactor: number | null;
  maxClosedTradeDrawdownPct: number;
  rankingScore: number | null;
  eligibleForSelection: boolean;
}

export interface WalkForwardCandidateEvaluation {
  candidateId: string;
  parameters: WalkForwardCandidateParameters;
  summary: WalkForwardWindowSummary;
}

export interface WalkForwardOptimizationOptions {
  /** Historical bars retained before each measured window for indicator and strategy warm-up. */
  warmupBars?: number;
  /** Minimum closed trades required before a phase may rank a candidate. */
  minimumClosedTrades?: number;
  /** Only the top training candidates are carried into validation. */
  validationShortlistSize?: number;
  /** Minimum closed OOS trades required to label the frozen result sufficiently sampled. */
  minimumOutOfSampleTrades?: number;
}

export interface WalkForwardOptimizationReport {
  schemaVersion: 1;
  method: 'SINGLE_FOLD_TRAIN_VALIDATION_FROZEN_OOS';
  status: 'SELECTED' | 'NO_ELIGIBLE_CANDIDATE';
  rankingMetric: 'NET_RETURN_PCT';
  windows: WalkForwardFold;
  controls: {
    warmupBars: number;
    embargoBars: number;
    minimumClosedTrades: number;
    validationShortlistSize: number;
    minimumOutOfSampleTrades: number;
    outOfSampleUsedForSelection: false;
  };
  trainingEvaluations: WalkForwardCandidateEvaluation[];
  validationEvaluations: WalkForwardCandidateEvaluation[];
  selectedCandidateId: string | null;
  selectedParameters: WalkForwardCandidateParameters | null;
  outOfSample: {
    status: 'NOT_EVALUATED' | 'EVALUATED';
    candidateId: string | null;
    summary: WalkForwardWindowSummary | null;
    sufficientlySampled: boolean;
  };
  limitations: string[];
}

const REQUIRED_STRATEGY_WARMUP_BARS = 50;
const REQUIRED_EMBARGO_BARS = 45;
const MAX_CANDIDATES = 20;

function resolveIntegerOption(
  name: string,
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`Walk-forward ${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return resolved;
}

function validateWindow(name: string, window: WalkForwardIndexWindow, candleCount: number): void {
  if (!Number.isInteger(window?.startIndex) || !Number.isInteger(window?.endIndex) ||
      window.startIndex < 0 || window.endIndex < window.startIndex ||
      window.endIndex >= candleCount) {
    throw new Error(`Walk-forward ${name} window must contain valid inclusive candle indexes.`);
  }
}

function validateCandidates(candidates: WalkForwardCandidate[]): void {
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > MAX_CANDIDATES) {
    throw new Error(`Walk-forward requires between 1 and ${MAX_CANDIDATES} candidates.`);
  }
  const ids = new Set<string>();
  for (const candidate of candidates) {
    const id = String(candidate?.id || '').trim();
    if (!id || id.length > 80 || ids.has(id)) {
      throw new Error('Walk-forward candidate IDs must be unique, non-empty strings no longer than 80 characters.');
    }
    ids.add(id);
    const parameters = candidate.parameters || {};
    const allowedKeys = new Set(['strategyMode', 'targetMode', 'minQualityScore', 'rsiFilter']);
    if (Object.keys(parameters).some(key => !allowedKeys.has(key))) {
      throw new Error(`Walk-forward candidate ${id} attempts to override a non-optimizable backtest setting.`);
    }
    if (parameters.strategyMode !== undefined &&
        !['trullas_divergence', 'ttm_squeeze_stack', 'stacked_ema_pullback'].includes(parameters.strategyMode)) {
      throw new Error(`Walk-forward candidate ${id} has an unsupported strategyMode.`);
    }
    if (parameters.targetMode !== undefined &&
        !['tranches', 'tp1', 'tp2'].includes(parameters.targetMode)) {
      throw new Error(`Walk-forward candidate ${id} has an unsupported targetMode.`);
    }
    if (parameters.minQualityScore !== undefined &&
        (!Number.isFinite(parameters.minQualityScore) ||
         parameters.minQualityScore < 0 || parameters.minQualityScore > 100)) {
      throw new Error(`Walk-forward candidate ${id} has an invalid minQualityScore.`);
    }
    if (parameters.rsiFilter &&
        (!Number.isFinite(parameters.rsiFilter.oversold) ||
         !Number.isFinite(parameters.rsiFilter.overbought) ||
         parameters.rsiFilter.oversold < 0 ||
         parameters.rsiFilter.overbought > 100 ||
         parameters.rsiFilter.oversold >= parameters.rsiFilter.overbought)) {
      throw new Error(`Walk-forward candidate ${id} has an invalid RSI filter.`);
    }
  }
}

function validateFold(fold: WalkForwardFold, candleCount: number, warmupBars: number): void {
  validateWindow('training', fold.train, candleCount);
  validateWindow('validation', fold.validation, candleCount);
  validateWindow('out-of-sample', fold.outOfSample, candleCount);
  if (!Number.isInteger(fold.embargoBars) || fold.embargoBars < REQUIRED_EMBARGO_BARS) {
    throw new Error(`Walk-forward embargo must be at least ${REQUIRED_EMBARGO_BARS} bars.`);
  }
  if (fold.train.startIndex < warmupBars) {
    throw new Error('Walk-forward training start must leave enough historical bars for strategy warm-up.');
  }
  if (fold.validation.startIndex - fold.train.endIndex - 1 < fold.embargoBars ||
      fold.outOfSample.startIndex - fold.validation.endIndex - 1 < fold.embargoBars) {
    throw new Error('Walk-forward windows overlap the required embargo; increase the gap between phases.');
  }
}

function summarizeTrades(
  trades: SimulatedTrade[],
  initialBalance: number,
  minimumClosedTrades: number,
): WalkForwardWindowSummary {
  const closed = trades
    .filter(trade => trade.status !== 'open')
    .slice()
    .sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime);
  const openTradeCount = trades.filter(trade => trade.status === 'open').length;
  const winners = closed.filter(trade => trade.netPnl > 0);
  const losers = closed.filter(trade => trade.netPnl < 0);
  const grossProfit = winners.reduce((sum, trade) => sum + trade.netPnl, 0);
  const grossLoss = Math.abs(losers.reduce((sum, trade) => sum + trade.netPnl, 0));
  const netPnl = closed.reduce((sum, trade) => sum + trade.netPnl, 0);
  const netReturnPct = initialBalance > 0 ? (netPnl / initialBalance) * 100 : 0;
  let equity = initialBalance;
  let peakEquity = initialBalance;
  let maxDrawdownPct = 0;
  for (const trade of closed) {
    equity += trade.netPnl;
    peakEquity = Math.max(peakEquity, equity);
    const drawdownPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    maxDrawdownPct = Math.max(maxDrawdownPct, drawdownPct);
  }
  const eligibleForSelection = closed.length >= minimumClosedTrades;
  return {
    closedTradeCount: closed.length,
    openTradeCount,
    winningTrades: winners.length,
    losingTrades: losers.length,
    winRatePct: closed.length > 0 ? (winners.length / closed.length) * 100 : 0,
    grossProfit: Number(grossProfit.toFixed(2)),
    grossLoss: Number(grossLoss.toFixed(2)),
    netPnl: Number(netPnl.toFixed(2)),
    netReturnPct: Number(netReturnPct.toFixed(4)),
    profitFactor: grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(4)) : null,
    maxClosedTradeDrawdownPct: Number(maxDrawdownPct.toFixed(4)),
    rankingScore: eligibleForSelection ? Number(netReturnPct.toFixed(4)) : null,
    eligibleForSelection,
  };
}

function evaluateWindow(
  candles: Candle[],
  baseConfig: BacktestConfig,
  candidate: WalkForwardCandidate,
  window: WalkForwardIndexWindow,
  warmupBars: number,
  minimumClosedTrades: number,
): WalkForwardCandidateEvaluation {
  const historyStartIndex = window.startIndex - warmupBars;
  const evaluationCandles = candles.slice(historyStartIndex, window.endIndex + 1);
  const parameters = candidate.parameters || {};
  const evaluationConfig: BacktestConfig = {
    ...baseConfig,
    ...(parameters.strategyMode !== undefined ? { strategyMode: parameters.strategyMode } : {}),
    ...(parameters.targetMode !== undefined ? { targetMode: parameters.targetMode } : {}),
    ...(parameters.minQualityScore !== undefined ? { minQualityScore: parameters.minQualityScore } : {}),
    ...(parameters.rsiFilter !== undefined ? { rsiFilter: parameters.rsiFilter } : {}),
    // Capital, risk and cost model deliberately remain fixed from baseConfig.
    evaluationStartIndex: warmupBars,
  };
  const result = runBacktest(evaluationCandles, evaluationConfig);
  return {
    candidateId: candidate.id,
    parameters: { ...candidate.parameters },
    summary: summarizeTrades(result.trades, baseConfig.initialBalance, minimumClosedTrades),
  };
}

function rankEvaluations(
  evaluations: WalkForwardCandidateEvaluation[],
): WalkForwardCandidateEvaluation[] {
  return evaluations.slice().sort((a, b) => {
    const aScore = a.summary.rankingScore ?? Number.NEGATIVE_INFINITY;
    const bScore = b.summary.rankingScore ?? Number.NEGATIVE_INFINITY;
    if (bScore !== aScore) return bScore - aScore;
    if (b.summary.netPnl !== a.summary.netPnl) return b.summary.netPnl - a.summary.netPnl;
    return a.candidateId.localeCompare(b.candidateId);
  });
}

/**
 * Runs one train/validation/frozen-OOS walk-forward fold.
 *
 * Every phase receives only candles preceding that phase's evaluation start
 * as warm-up. Candidate parameters are ranked on training and selected on
 * validation. The selected candidate is then evaluated once on OOS; OOS
 * metrics never participate in selection or parameter changes.
 */
export function runWalkForwardOptimization(input: {
  candles: Candle[];
  baseConfig: BacktestConfig;
  candidates: WalkForwardCandidate[];
  fold: WalkForwardFold;
  options?: WalkForwardOptimizationOptions;
}): WalkForwardOptimizationReport {
  const { candles, baseConfig, candidates, fold } = input;
  if (!Array.isArray(candles) || candles.length < 1) {
    throw new Error('Walk-forward requires a non-empty historical candle series.');
  }
  if (!Number.isFinite(baseConfig.initialBalance) || baseConfig.initialBalance <= 0) {
    throw new Error('Walk-forward initialBalance must be a positive finite number.');
  }
  validateCandidates(candidates);
  const warmupBars = resolveIntegerOption(
    'warmupBars',
    input.options?.warmupBars,
    REQUIRED_STRATEGY_WARMUP_BARS,
    REQUIRED_STRATEGY_WARMUP_BARS,
    Math.min(candles.length, 10_000),
  );
  const minimumClosedTrades = resolveIntegerOption(
    'minimumClosedTrades',
    input.options?.minimumClosedTrades,
    3,
    0,
    100_000,
  );
  const validationShortlistSize = Math.min(candidates.length, resolveIntegerOption(
    'validationShortlistSize',
    input.options?.validationShortlistSize,
    3,
    1,
    MAX_CANDIDATES,
  ));
  const minimumOutOfSampleTrades = resolveIntegerOption(
    'minimumOutOfSampleTrades',
    input.options?.minimumOutOfSampleTrades,
    5,
    0,
    100_000,
  );
  validateFold(fold, candles.length, warmupBars);

  const trainingEvaluations = rankEvaluations(candidates.map(candidate =>
    evaluateWindow(
      candles,
      baseConfig,
      candidate,
      fold.train,
      warmupBars,
      minimumClosedTrades,
    )
  ));
  const trainingShortlist = trainingEvaluations
    .filter(evaluation => evaluation.summary.eligibleForSelection)
    .slice(0, validationShortlistSize);
  const candidateById = new Map(candidates.map(candidate => [candidate.id, candidate]));
  const validationEvaluations = rankEvaluations(trainingShortlist.map(trainingEvaluation => {
    const candidate = candidateById.get(trainingEvaluation.candidateId)!;
    return evaluateWindow(
      candles,
      baseConfig,
      candidate,
      fold.validation,
      warmupBars,
      minimumClosedTrades,
    );
  }));
  const selected = validationEvaluations.find(evaluation => evaluation.summary.eligibleForSelection) || null;
  const selectedCandidate = selected ? candidateById.get(selected.candidateId)! : null;

  let outOfSample: WalkForwardOptimizationReport['outOfSample'] = {
    status: 'NOT_EVALUATED',
    candidateId: null,
    summary: null,
    sufficientlySampled: false,
  };
  if (selectedCandidate) {
    const frozenResult = evaluateWindow(
      candles,
      baseConfig,
      selectedCandidate,
      fold.outOfSample,
      warmupBars,
      0,
    );
    outOfSample = {
      status: 'EVALUATED',
      candidateId: selectedCandidate.id,
      // Preserve OOS measurements, but suppress any ranking field so OOS
      // cannot be reused as a parameter-selection score.
      summary: {
        ...frozenResult.summary,
        rankingScore: null,
        eligibleForSelection: false,
      },
      sufficientlySampled: frozenResult.summary.closedTradeCount >= minimumOutOfSampleTrades,
    };
  }

  return {
    schemaVersion: 1,
    method: 'SINGLE_FOLD_TRAIN_VALIDATION_FROZEN_OOS',
    status: selectedCandidate ? 'SELECTED' : 'NO_ELIGIBLE_CANDIDATE',
    rankingMetric: 'NET_RETURN_PCT',
    windows: {
      train: { ...fold.train },
      validation: { ...fold.validation },
      outOfSample: { ...fold.outOfSample },
      embargoBars: fold.embargoBars,
    },
    controls: {
      warmupBars,
      embargoBars: fold.embargoBars,
      minimumClosedTrades,
      validationShortlistSize,
      minimumOutOfSampleTrades,
      outOfSampleUsedForSelection: false,
    },
    trainingEvaluations,
    validationEvaluations,
    selectedCandidateId: selectedCandidate?.id || null,
    selectedParameters: selectedCandidate ? { ...selectedCandidate.parameters } : null,
    outOfSample,
    limitations: [
      'This implementation evaluates one explicitly configured train/validation/out-of-sample fold; rolling multi-fold aggregation is a follow-up increment.',
      'Candidate ranking uses net return percentage after the configured deterministic cost model. It is not a statistical robustness test and does not replace DSR, PBO, Monte Carlo, block bootstrap or cost stress.',
      'The reported drawdown is calculated from closed-trade P&L in exit-time order; it is not an intraday mark-to-market portfolio drawdown.',
      'Options-specific quote, IV, spread, expiry, early-exercise, assignment and settlement simulation remains separate from this STOCK historical backtest.',
    ],
  };
}

export interface RollingWalkForwardFoldResult {
  foldIndex: number;
  report: WalkForwardOptimizationReport;
}

export interface RollingWalkForwardReport {
  schemaVersion: 1;
  method: 'ROLLING_MULTI_FOLD_FROZEN_OOS';
  status: 'COMPLETE' | 'PARTIAL' | 'NO_ELIGIBLE_FOLDS';
  foldCount: number;
  folds: RollingWalkForwardFoldResult[];
  controls: {
    foldsChronological: true;
    outOfSampleWindowsDisjoint: true;
    outOfSampleUsedForSelection: false;
  };
  outOfSampleAggregate: {
    evaluatedFoldCount: number;
    sufficientlySampledFoldCount: number;
    insufficientlySampledFoldCount: number;
    closedTradeCount: number;
    openTradeCount: number;
    winningTrades: number;
    losingTrades: number;
    winRatePct: number;
    grossProfit: number;
    grossLoss: number;
    netPnl: number;
    /** Sum of OOS net P&L divided by one fixed starting balance; not a compounded portfolio return. */
    sumOfOosNetPnlPctOfFixedInitialBalance: number;
    profitFactor: number | null;
    worstFoldClosedTradeDrawdownPct: number;
    meanFoldClosedTradeDrawdownPct: number;
    selectedCandidates: Array<{ foldIndex: number; candidateId: string }>;
    allEvaluatedFoldsSufficientlySampled: boolean;
  };
  limitations: string[];
}

/**
 * Evaluates a chronological series of independently selected train/validation/
 * frozen-OOS folds. The next fold's training period must start after the
 * previous fold's OOS period ends, so previously observed OOS data can become
 * historical training data only in a later fold.
 *
 * OOS results are aggregated for reporting only. They are never used to
 * change a candidate selection, parameter set, or later fold's train window.
 */
export function runRollingWalkForwardOptimization(input: {
  candles: Candle[];
  baseConfig: BacktestConfig;
  candidates: WalkForwardCandidate[];
  folds: WalkForwardFold[];
  options?: WalkForwardOptimizationOptions;
}): RollingWalkForwardReport {
  if (!Array.isArray(input.folds) || input.folds.length < 2) {
    throw new Error('Rolling walk-forward requires at least two chronological folds.');
  }
  for (let index = 1; index < input.folds.length; index++) {
    const previousOosEnd = input.folds[index - 1].outOfSample.endIndex;
    const nextTrainStart = input.folds[index].train.startIndex;
    if (!Number.isInteger(nextTrainStart) || nextTrainStart <= previousOosEnd) {
      throw new Error('Rolling walk-forward folds must be chronological with disjoint OOS windows; each next training window must start after the previous OOS end.');
    }
  }

  const folds: RollingWalkForwardFoldResult[] = input.folds.map((fold, index) => ({
    foldIndex: index + 1,
    report: runWalkForwardOptimization({
      candles: input.candles,
      baseConfig: input.baseConfig,
      candidates: input.candidates,
      fold,
      options: input.options,
    }),
  }));
  const evaluated = folds.filter(result => result.report.outOfSample.status === 'EVALUATED' &&
    result.report.outOfSample.summary !== null);
  const summaries = evaluated.map(result => result.report.outOfSample.summary!);
  const closedTradeCount = summaries.reduce((sum, summary) => sum + summary.closedTradeCount, 0);
  const openTradeCount = summaries.reduce((sum, summary) => sum + summary.openTradeCount, 0);
  const winningTrades = summaries.reduce((sum, summary) => sum + summary.winningTrades, 0);
  const losingTrades = summaries.reduce((sum, summary) => sum + summary.losingTrades, 0);
  const grossProfit = summaries.reduce((sum, summary) => sum + summary.grossProfit, 0);
  const grossLoss = summaries.reduce((sum, summary) => sum + summary.grossLoss, 0);
  const netPnl = summaries.reduce((sum, summary) => sum + summary.netPnl, 0);
  const drawdowns = summaries.map(summary => summary.maxClosedTradeDrawdownPct);
  const sufficientlySampledFoldCount = folds.filter(result =>
    result.report.outOfSample.sufficientlySampled
  ).length;
  const selectedCandidates = folds
    .filter(result => result.report.selectedCandidateId !== null)
    .map(result => ({
      foldIndex: result.foldIndex,
      candidateId: result.report.selectedCandidateId!,
    }));

  return {
    schemaVersion: 1,
    method: 'ROLLING_MULTI_FOLD_FROZEN_OOS',
    status: evaluated.length === folds.length
      ? 'COMPLETE'
      : evaluated.length > 0 ? 'PARTIAL' : 'NO_ELIGIBLE_FOLDS',
    foldCount: folds.length,
    folds,
    controls: {
      foldsChronological: true,
      outOfSampleWindowsDisjoint: true,
      outOfSampleUsedForSelection: false,
    },
    outOfSampleAggregate: {
      evaluatedFoldCount: evaluated.length,
      sufficientlySampledFoldCount,
      insufficientlySampledFoldCount: folds.length - sufficientlySampledFoldCount,
      closedTradeCount,
      openTradeCount,
      winningTrades,
      losingTrades,
      winRatePct: closedTradeCount > 0 ? Number((winningTrades / closedTradeCount * 100).toFixed(4)) : 0,
      grossProfit: Number(grossProfit.toFixed(2)),
      grossLoss: Number(grossLoss.toFixed(2)),
      netPnl: Number(netPnl.toFixed(2)),
      sumOfOosNetPnlPctOfFixedInitialBalance: input.baseConfig.initialBalance > 0
        ? Number((netPnl / input.baseConfig.initialBalance * 100).toFixed(4))
        : 0,
      profitFactor: grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(4)) : null,
      worstFoldClosedTradeDrawdownPct: drawdowns.length > 0 ? Number(Math.max(...drawdowns).toFixed(4)) : 0,
      meanFoldClosedTradeDrawdownPct: drawdowns.length > 0
        ? Number((drawdowns.reduce((sum, value) => sum + value, 0) / drawdowns.length).toFixed(4))
        : 0,
      selectedCandidates,
      allEvaluatedFoldsSufficientlySampled: evaluated.length === folds.length &&
        sufficientlySampledFoldCount === folds.length,
    },
    limitations: [
      'Each fold independently selects its candidate on training and validation. Aggregated OOS metrics are report-only and do not influence any fold selection.',
      'The reported combined OOS return is the sum of fold net P&L divided by one fixed initial balance; it is not a compounded portfolio equity curve.',
      'Fold drawdowns are summarized separately from closed-trade P&L and are not an intraday mark-to-market drawdown.',
      'This rolling evaluator does not replace DSR, PBO, Monte Carlo/block bootstrap, cost stress or parameter sensitivity analysis.',
      'Options-specific quote, IV, spread, expiry, early-exercise, assignment and settlement simulation remains separate.',
    ],
  };
}
