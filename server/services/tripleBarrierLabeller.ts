import {
  POLICIES,
  simulateExit,
  summarize,
  type Bar,
  type Direction,
  type ExitPolicy,
} from '../../src/utils/trullasOutcomeEngine.ts';
import {
  evaluateStockCandidatePointInTime,
  type PointInTimeMacroInputs,
} from '../../src/utils/stockCandidateEvaluation.ts';
import type { Candle } from '../../src/utils/trullasStrategy.ts';

export type JudgeDisposition = 'APPROVE' | 'REDUCE' | 'REJECT';

export interface StockTripleBarrierCandidateInput {
  candidateId: string;
  assetClass: 'STOCK';
  symbol: string;
  signalTimestamp: number;
  signalDate: string;
  /** Optional decision time; bars before the actual review are excluded to avoid look-ahead. */
  decisionTimestamp?: number;
  direction: Direction;
  entryReferencePrice: number;
  stopPrice: number;
  atr: number;
  tp1Price?: number;
  tp2Price?: number;
  confluenceScore?: number;
  ml4tScore?: number | null;
  macroSafety?: string | null;
  disposition: JudgeDisposition;
  confidence?: number;
  sourceLabel?: string;
}

export interface OptionTripleBarrierCandidateInput {
  candidateId: string;
  assetClass: 'OPTION';
  symbol: string;
  contractId: string;
  signalTimestamp: number;
  signalDate: string;
  disposition: JudgeDisposition;
  entryPremium: number;
  exitValue: number | null;
  contractReturnPct: number | null;
  lifecycleStatus: 'OPEN' | 'CLOSED' | 'EXPIRED' | 'ASSIGNED' | 'EXERCISED';
  roundTripCostBps?: number;
  sourceLabel?: string;
}

export interface TripleBarrierLabeledOutcome {
  candidateId: string;
  assetClass: 'STOCK' | 'OPTION';
  symbol: string;
  contractId?: string;
  signalTimestamp: number;
  signalDate: string;
  exitTimestamp?: number | null;
  direction?: Direction;
  disposition: JudgeDisposition;
  counterfactual: boolean;
  status: 'CLOSED' | 'OPEN' | 'VOID';
  outcomeClass: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'UNRESOLVED';
  exitReason: string;
  entryFillPrice: number | null;
  exitPrice: number | null;
  barsHeld: number;
  rGross: number | null;
  costR: number | null;
  rNet: number | null;
  mfeR: number | null;
  maeR: number | null;
  contractReturnPct?: number | null;
  confluenceScore?: number;
  macroSafety?: string | null;
  voidReason?: string;
}

export interface BucketExpectancySummary {
  label: string;
  totalCandidates: number;
  closedCount: number;
  openCount: number;
  voidCount: number;
  wins: number;
  losses: number;
  neutralCount: number;
  winRatePct: number | null;
  winRate95Ci: { lowerPct: number; upperPct: number } | null;
  meanRNet: number | null;
  medianRNet: number | null;
  totalRNet: number | null;
  profitFactor: number | null;
  avgMfeR: number | null;
  avgMaeR: number | null;
  tpHitCount: number;
  slHitCount: number;
  timeStopCount: number;
}

export interface CommitteeAblationReport {
  schemaVersion: '1.0.0';
  evaluatedAt: string;
  assetClass: 'STOCK';
  evaluationMode: 'HISTORICAL_SIGNAL_ABLATION' | 'LIVE_JOURNAL_RECORDS';
  policy: {
    name: string;
    stopR: number;
    targetR: number | null;
    maxHorizonBars: number;
    roundTripBps: number;
  };
  baselineAll: BucketExpectancySummary;
  committeeAccepted: BucketExpectancySummary;
  committeeApproveOnly: BucketExpectancySummary;
  committeeReduceOnly: BucketExpectancySummary;
  committeeRejectedCounterfactual: BucketExpectancySummary;
  incrementalExpectancyDeltaR: number | null;
  rejectionFilterEdgeR: number | null;
  rejectedFalseNegativeCount: number;
  rejectedPreventedLossCount: number;
  falseRejectionRatePct: number | null;
  significanceStatus:
    | 'INSUFFICIENT_SAMPLE'
    | 'VALUE_ADDED'
    | 'VALUE_NEUTRAL_OR_NEGATIVE';
  notes: string[];
  outcomes: TripleBarrierLabeledOutcome[];
}

export interface OptionCounterfactualSummary {
  schemaVersion: '1.0.0';
  evaluatedAt: string;
  assetClass: 'OPTION';
  totalContracts: number;
  closedContracts: number;
  meanContractReturnPct: number | null;
  rejectedContractCount: number;
  rejectedMeanContractReturnPct: number | null;
  underlyingSubstitutionBlocked: true;
  outcomes: TripleBarrierLabeledOutcome[];
}

const WILSON_Z_95 = 1.959963984540054;

function wilsonPctInterval(
  wins: number,
  n: number,
): { lowerPct: number; upperPct: number } | null {
  if (n <= 0) return null;
  const z2 = WILSON_Z_95 ** 2;
  const p = wins / n;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin =
    (WILSON_Z_95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n ** 2))) / denom;
  return {
    lowerPct: Number((Math.max(0, center - margin) * 100).toFixed(2)),
    upperPct: Number((Math.min(1, center + margin) * 100).toFixed(2)),
  };
}

function classifyRNet(rNet: number): 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' {
  if (rNet > 0.05) return 'POSITIVE';
  if (rNet < -0.05) return 'NEGATIVE';
  return 'NEUTRAL';
}

function toOutcomeCandles(candles: Candle[], afterTimestamp: number): Candle[] {
  return candles
    .filter(
      (c) =>
        c &&
        Number.isFinite(Number(c.timestamp)) &&
        Number(c.timestamp) > afterTimestamp &&
        Number.isFinite(Number(c.open)) &&
        Number.isFinite(Number(c.high)) &&
        Number.isFinite(Number(c.low)) &&
        Number.isFinite(Number(c.close)) &&
        Number(c.open) > 0 &&
        Number(c.close) > 0,
    )
    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
}

function toOutcomeBars(candles: Candle[], afterTimestamp: number): Bar[] {
  return toOutcomeCandles(candles, afterTimestamp).map((c) => ({
    o: Number(c.open),
    h: Number(c.high),
    l: Number(c.low),
    c: Number(c.close),
  }));
}

export function labelStockCandidateTripleBarrier(
  candidate: StockTripleBarrierCandidateInput,
  candles: Candle[],
  policy: ExitPolicy = POLICIES.X1_fixed_v1,
): TripleBarrierLabeledOutcome {
  const counterfactual = candidate.disposition === 'REJECT';
  const afterTimestamp = Math.max(
    candidate.signalTimestamp,
    Number.isFinite(candidate.decisionTimestamp) ? Number(candidate.decisionTimestamp) : candidate.signalTimestamp,
  );
  const forwardCandles = toOutcomeCandles(candles, afterTimestamp);
  const forwardBars = forwardCandles.map((c) => ({ o: Number(c.open), h: Number(c.high), l: Number(c.low), c: Number(c.close) }));
  const res = simulateExit(
    {
      id: candidate.candidateId,
      symbol: candidate.symbol,
      direction: candidate.direction,
      timeframe: '1d',
      entry: candidate.entryReferencePrice,
      stop: candidate.stopPrice,
      atr: candidate.atr,
      tp1Price: candidate.tp1Price,
      tp2Price: candidate.tp2Price,
    },
    forwardBars,
    policy,
  );

  if (res.status === 'void') {
    return {
      candidateId: candidate.candidateId,
      assetClass: 'STOCK',
      symbol: candidate.symbol,
      signalTimestamp: candidate.signalTimestamp,
      signalDate: candidate.signalDate,
      direction: candidate.direction,
      disposition: candidate.disposition,
      counterfactual,
      status: 'VOID',
      outcomeClass: 'UNRESOLVED',
      exitReason: res.voidReason || 'void',
      entryFillPrice: null,
      exitPrice: null,
      barsHeld: 0,
      rGross: null,
      costR: null,
      rNet: null,
      mfeR: null,
      maeR: null,
      confluenceScore: candidate.confluenceScore,
      macroSafety: candidate.macroSafety ?? null,
      voidReason: res.voidReason,
    };
  }

  if (res.status === 'open') {
    return {
      candidateId: candidate.candidateId,
      assetClass: 'STOCK',
      symbol: candidate.symbol,
      signalTimestamp: candidate.signalTimestamp,
      signalDate: candidate.signalDate,
      direction: candidate.direction,
      disposition: candidate.disposition,
      counterfactual,
      status: 'OPEN',
      outcomeClass: 'UNRESOLVED',
      exitReason: res.openReason || 'open',
      entryFillPrice: res.entryFill ?? null,
      exitPrice: null,
      barsHeld: res.barsHeld ?? 0,
      rGross: res.markR !== undefined ? Number(res.markR.toFixed(4)) : null,
      costR: res.costR !== undefined ? Number(res.costR.toFixed(4)) : null,
      rNet: res.markNet !== undefined ? Number(res.markNet.toFixed(4)) : null,
      mfeR: res.mfeR !== undefined ? Number(res.mfeR.toFixed(4)) : null,
      maeR: res.maeR !== undefined ? Number(res.maeR.toFixed(4)) : null,
      confluenceScore: candidate.confluenceScore,
      macroSafety: candidate.macroSafety ?? null,
    };
  }

  const rNet = Number((res.rNet ?? 0).toFixed(4));
  return {
    candidateId: candidate.candidateId,
    assetClass: 'STOCK',
    symbol: candidate.symbol,
    signalTimestamp: candidate.signalTimestamp,
    signalDate: candidate.signalDate,
    exitTimestamp: res.exitIdx !== undefined && forwardCandles[res.exitIdx]
      ? Number(forwardCandles[res.exitIdx].timestamp)
      : null,
    direction: candidate.direction,
    disposition: candidate.disposition,
    counterfactual,
    status: 'CLOSED',
    outcomeClass: classifyRNet(rNet),
    exitReason: res.exitReason || 'sl',
    entryFillPrice: res.entryFill !== undefined ? Number(res.entryFill.toFixed(4)) : null,
    exitPrice: res.exitPrice !== undefined ? Number(res.exitPrice.toFixed(4)) : null,
    barsHeld: res.barsHeld ?? 0,
    rGross: res.rGross !== undefined ? Number(res.rGross.toFixed(4)) : null,
    costR: res.costR !== undefined ? Number(res.costR.toFixed(4)) : null,
    rNet,
    mfeR: res.mfeR !== undefined ? Number(res.mfeR.toFixed(4)) : null,
    maeR: res.maeR !== undefined ? Number(res.maeR.toFixed(4)) : null,
    confluenceScore: candidate.confluenceScore,
    macroSafety: candidate.macroSafety ?? null,
  };
}

function summarizeBucket(
  label: string,
  rows: TripleBarrierLabeledOutcome[],
): BucketExpectancySummary {
  const closed = rows.filter((r) => r.status === 'CLOSED' && r.rNet !== null);
  const openCount = rows.filter((r) => r.status === 'OPEN').length;
  const voidCount = rows.filter((r) => r.status === 'VOID').length;
  const rs = closed.map((r) => r.rNet!);
  const stats = summarize(rs);
  const wins = closed.filter((r) => r.rNet! > 0).length;
  const losses = closed.filter((r) => r.rNet! < 0).length;
  const neutralCount = closed.length - wins - losses;
  const mfeVals = closed.map((r) => r.mfeR).filter((v): v is number => v !== null);
  const maeVals = closed.map((r) => r.maeR).filter((v): v is number => v !== null);
  const tpHitCount = closed.filter((r) => r.exitReason === 'tp1' || r.exitReason === 'tp2').length;
  const slHitCount = closed.filter((r) => r.exitReason === 'sl').length;
  const timeStopCount = closed.filter((r) => r.exitReason === 'time').length;

  return {
    label,
    totalCandidates: rows.length,
    closedCount: closed.length,
    openCount,
    voidCount,
    wins,
    losses,
    neutralCount,
    winRatePct: closed.length > 0 ? Number(((wins / closed.length) * 100).toFixed(2)) : null,
    winRate95Ci: wilsonPctInterval(wins, closed.length),
    meanRNet: closed.length > 0 && Number.isFinite(stats.mean) ? Number(stats.mean.toFixed(4)) : null,
    medianRNet:
      closed.length > 0 && Number.isFinite(stats.median) ? Number(stats.median.toFixed(4)) : null,
    totalRNet: closed.length > 0 ? Number(stats.sum.toFixed(4)) : null,
    profitFactor: stats.pf !== null && Number.isFinite(stats.pf) ? Number(stats.pf.toFixed(3)) : null,
    avgMfeR:
      mfeVals.length > 0
        ? Number((mfeVals.reduce((a, b) => a + b, 0) / mfeVals.length).toFixed(3))
        : null,
    avgMaeR:
      maeVals.length > 0
        ? Number((maeVals.reduce((a, b) => a + b, 0) / maeVals.length).toFixed(3))
        : null,
    tpHitCount,
    slHitCount,
    timeStopCount,
  };
}

export function evaluateStockCommitteeAblation(params: {
  candidates: StockTripleBarrierCandidateInput[];
  candlesBySymbol: Record<string, Candle[]>;
  policy?: ExitPolicy;
  evaluationMode?: 'HISTORICAL_SIGNAL_ABLATION' | 'LIVE_JOURNAL_RECORDS';
  nowMs?: number;
}): CommitteeAblationReport {
  const policy = params.policy ?? POLICIES.X1_fixed_v1;
  const evaluatedAt = new Date(params.nowMs ?? Date.now()).toISOString();
  const outcomes = params.candidates.map((candidate) => {
    const candles = params.candlesBySymbol[candidate.symbol.toUpperCase()] ?? [];
    return labelStockCandidateTripleBarrier(candidate, candles, policy);
  });

  const baselineAll = summarizeBucket('Deterministic Baseline (All Candidates)', outcomes);
  const acceptedRows = outcomes.filter(
    (o) => o.disposition === 'APPROVE' || o.disposition === 'REDUCE',
  );
  const approveRows = outcomes.filter((o) => o.disposition === 'APPROVE');
  const reduceRows = outcomes.filter((o) => o.disposition === 'REDUCE');
  const rejectedRows = outcomes.filter((o) => o.disposition === 'REJECT');

  const committeeAccepted = summarizeBucket('Committee Accepted (APPROVE + REDUCE)', acceptedRows);
  const committeeApproveOnly = summarizeBucket('Committee APPROVE Only', approveRows);
  const committeeReduceOnly = summarizeBucket('Committee REDUCE Only', reduceRows);
  const committeeRejectedCounterfactual = summarizeBucket(
    'Counterfactual Rejected (REJECT)',
    rejectedRows,
  );

  const incrementalExpectancyDeltaR =
    committeeAccepted.meanRNet !== null && baselineAll.meanRNet !== null
      ? Number((committeeAccepted.meanRNet - baselineAll.meanRNet).toFixed(4))
      : null;

  const rejectionFilterEdgeR =
    committeeAccepted.meanRNet !== null && committeeRejectedCounterfactual.meanRNet !== null
      ? Number(
          (committeeAccepted.meanRNet - committeeRejectedCounterfactual.meanRNet).toFixed(4),
        )
      : null;

  const closedRejected = rejectedRows.filter((r) => r.status === 'CLOSED' && r.rNet !== null);
  const rejectedFalseNegativeCount = closedRejected.filter((r) => r.rNet! > 0).length;
  const rejectedPreventedLossCount = closedRejected.filter((r) => r.rNet! < 0).length;
  const falseRejectionRatePct =
    closedRejected.length > 0
      ? Number(((rejectedFalseNegativeCount / closedRejected.length) * 100).toFixed(2))
      : null;

  let significanceStatus: CommitteeAblationReport['significanceStatus'] = 'INSUFFICIENT_SAMPLE';
  const notes: string[] = [];

  if (
    committeeAccepted.closedCount < 10 ||
    committeeRejectedCounterfactual.closedCount < 10
  ) {
    notes.push(
      `Sample size check: accepted N=${committeeAccepted.closedCount}, counterfactual rejected N=${committeeRejectedCounterfactual.closedCount} (require >= 10 closed outcomes in both buckets before claiming statistical AI edge).`,
    );
  } else if (
    incrementalExpectancyDeltaR !== null &&
    rejectionFilterEdgeR !== null &&
    incrementalExpectancyDeltaR > 0 &&
    rejectionFilterEdgeR > 0
  ) {
    significanceStatus = 'VALUE_ADDED';
    notes.push(
      `Committee filter improved net expectancy by +${incrementalExpectancyDeltaR.toFixed(3)}R over baseline (accepted vs counterfactual rejected spread: +${rejectionFilterEdgeR.toFixed(3)}R).`,
    );
  } else {
    significanceStatus = 'VALUE_NEUTRAL_OR_NEGATIVE';
    notes.push(
      'Committee filter did not beat deterministic baseline after 10 bps round-trip cost; review Judge rejection thresholds.',
    );
  }

  return {
    schemaVersion: '1.0.0',
    evaluatedAt,
    assetClass: 'STOCK',
    evaluationMode: params.evaluationMode ?? 'LIVE_JOURNAL_RECORDS',
    policy: {
      name: policy.name,
      stopR: -1,
      targetR: policy.tp1R,
      maxHorizonBars:
        typeof policy.timeStop?.maxBars === 'object'
          ? policy.timeStop.maxBars['1d']
          : policy.timeStop?.maxBars ?? 15,
      roundTripBps: policy.cost.roundTripBps,
    },
    baselineAll,
    committeeAccepted,
    committeeApproveOnly,
    committeeReduceOnly,
    committeeRejectedCounterfactual,
    incrementalExpectancyDeltaR,
    rejectionFilterEdgeR,
    rejectedFalseNegativeCount,
    rejectedPreventedLossCount,
    falseRejectionRatePct,
    significanceStatus,
    notes,
    outcomes,
  };
}

/**
 * Evaluates OPTION candidates strictly on contract premium / lifecycle outcomes.
 * Never substitutes underlying stock return as option P&L.
 */
export function evaluateOptionCounterfactualOutcomes(
  candidates: OptionTripleBarrierCandidateInput[],
  nowMs?: number,
): OptionCounterfactualSummary {
  const evaluatedAt = new Date(nowMs ?? Date.now()).toISOString();
  const outcomes: TripleBarrierLabeledOutcome[] = candidates.map((item) => {
    const isClosed = ['CLOSED', 'EXPIRED', 'ASSIGNED', 'EXERCISED'].includes(
      item.lifecycleStatus,
    );
    const hasReturn =
      typeof item.contractReturnPct === 'number' && Number.isFinite(item.contractReturnPct);
    const rNet = hasReturn ? Number((item.contractReturnPct! / 100).toFixed(4)) : null;
    return {
      candidateId: item.candidateId,
      assetClass: 'OPTION',
      symbol: item.symbol,
      contractId: item.contractId,
      signalTimestamp: item.signalTimestamp,
      signalDate: item.signalDate,
      disposition: item.disposition,
      counterfactual: item.disposition === 'REJECT',
      status: isClosed && hasReturn ? 'CLOSED' : 'OPEN',
      outcomeClass:
        isClosed && rNet !== null
          ? rNet > 0.02
            ? 'POSITIVE'
            : rNet < -0.02
              ? 'NEGATIVE'
              : 'NEUTRAL'
          : 'UNRESOLVED',
      exitReason: item.lifecycleStatus.toLowerCase(),
      entryFillPrice: item.entryPremium,
      exitPrice: item.exitValue,
      barsHeld: 0,
      rGross: rNet,
      costR: null,
      rNet,
      mfeR: null,
      maeR: null,
      contractReturnPct: item.contractReturnPct,
    };
  });

  const closed = outcomes.filter((o) => o.status === 'CLOSED' && o.contractReturnPct != null);
  const rejectedClosed = closed.filter((o) => o.disposition === 'REJECT');
  const mean = (arr: number[]) =>
    arr.length > 0 ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : null;

  return {
    schemaVersion: '1.0.0',
    evaluatedAt,
    assetClass: 'OPTION',
    totalContracts: outcomes.length,
    closedContracts: closed.length,
    meanContractReturnPct: mean(closed.map((o) => o.contractReturnPct!)),
    rejectedContractCount: rejectedClosed.length,
    rejectedMeanContractReturnPct: mean(rejectedClosed.map((o) => o.contractReturnPct!)),
    underlyingSubstitutionBlocked: true,
    outcomes,
  };
}

/**
 * Generates deterministic, point-in-time matured STOCK candidate signals over closed
 * historical bars (>=17 bars prior to end of series so the 15D Triple-Barrier horizon matures)
 * paired with reproducible counterfactual Judge buckets (APPROVE / REDUCE / REJECT)
 * purely for historical ablation benchmarking.
 */
export function buildHistoricalStockCounterfactualBenchmark(params: {
  seriesBySymbol: Array<{ symbol: string; sector?: string; candles: Candle[] }>;
  macroInputs?: PointInTimeMacroInputs | null;
  warmupBars?: number;
  horizonGuardBars?: number;
  sampleStep?: number;
}): {
  candidates: StockTripleBarrierCandidateInput[];
  candlesBySymbol: Record<string, Candle[]>;
} {
  const warmup = Math.max(50, Math.floor(params.warmupBars ?? 55));
  const horizonGuard = Math.max(16, Math.floor(params.horizonGuardBars ?? 17));
  const step = Math.max(1, Math.floor(params.sampleStep ?? 5));
  const candidates: StockTripleBarrierCandidateInput[] = [];
  const candlesBySymbol: Record<string, Candle[]> = {};

  for (const series of params.seriesBySymbol) {
    const symbol = String(series.symbol || '').trim().toUpperCase();
    const candles = Array.isArray(series.candles) ? series.candles : [];
    if (!symbol || candles.length <= warmup + horizonGuard) continue;
    candlesBySymbol[symbol] = candles;

    const endIdx = candles.length - horizonGuard;
    for (let idx = warmup; idx <= endIdx; idx += step) {
      const prefix = candles.slice(0, idx + 1);
      const asOfTimestamp = Number(prefix[prefix.length - 1].timestamp);
      const evaluated = evaluateStockCandidatePointInTime({
        symbol,
        sector: series.sector ?? 'ETFs & Index',
        candles: prefix,
        asOfTimestamp,
        fetchedAtMs: asOfTimestamp,
        minConfluenceScore: 0,
        macroInputs: params.macroInputs ?? undefined,
      });

      const primarySetup = evaluated.activeSetups[0];
      const atr = Math.max(0.01, evaluated.atr || evaluated.currentPrice * 0.02);
      const dir: Direction = evaluated.direction === 'BEARISH' ? 'short' : 'long';
      const entry = evaluated.currentPrice;
      const fallbackStop = dir === 'long' ? entry - 1.5 * atr : entry + 1.5 * atr;
      const rawStop =
        primarySetup &&
        Number.isFinite(primarySetup.stopLoss) &&
        (dir === 'long' ? primarySetup.stopLoss < entry : primarySetup.stopLoss > entry)
          ? primarySetup.stopLoss
          : fallbackStop;
      const stopDistance = Math.max(0.25 * atr, Math.abs(entry - rawStop));
      const stopPrice = Number((dir === 'long' ? entry - stopDistance : entry + stopDistance).toFixed(4));

      // Deterministic ablation tiers simulating Judge selectivity without look-ahead:
      let disposition: JudgeDisposition = 'REJECT';
      if (
        evaluated.signalPresent &&
        evaluated.confluenceScore >= 65 &&
        (!evaluated.macroRegime || evaluated.macroRegime.safetyStatus === 'SAFE_RISK_ON')
      ) {
        disposition = 'APPROVE';
      } else if (
        evaluated.confluenceScore >= 52 &&
        (!evaluated.macroRegime || evaluated.macroRegime.allowNewEntries)
      ) {
        disposition = 'REDUCE';
      }

      candidates.push({
        candidateId: `${symbol}_${evaluated.evaluatedBarDate}_${idx}`,
        assetClass: 'STOCK',
        symbol,
        signalTimestamp: evaluated.evaluatedBarTimestamp,
        signalDate: evaluated.evaluatedBarDate,
        direction: dir,
        entryReferencePrice: entry,
        stopPrice,
        atr,
        confluenceScore: evaluated.confluenceScore,
        ml4tScore: evaluated.ml4tProfile?.ml4tScore ?? null,
        macroSafety: evaluated.macroRegime?.safetyStatus ?? null,
        disposition,
        sourceLabel: 'HISTORICAL_SIGNAL_ABLATION',
      });
    }
  }

  return { candidates, candlesBySymbol };
}
