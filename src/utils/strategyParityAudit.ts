import { evaluateBacktestCandidateAtBar } from './backtestEngine.ts';
import {
  evaluateStockCandidatePointInTime,
  reconstructHistoricalMacroRegime,
  type PointInTimeMacroInputs,
  type StockCandidateEvaluation,
} from './stockCandidateEvaluation.ts';
import type { Candle } from './trullasStrategy.ts';

export interface ParityBarObservation {
  symbol: string;
  barIndex: number;
  barDate: string;
  barTimestamp: number;
  backtestScore: number;
  shadowScore: number;
  scoreDelta: number;
  backtestGrade: string | null;
  shadowGrade: string | null;
  ml4tScore: number | null;
  shadowMl4tScore: number | null;
  macroSafety: string | null;
  backtestEligible: boolean;
  shadowEligible: boolean;
  signalMatched: boolean;
  directionMatched: boolean;
  scoreMatched: boolean;
  ml4tMatched: boolean;
  macroMatched: boolean;
  eligibilityMatched: boolean;
  lookAheadInvariant: boolean;
  fullMatch: boolean;
  mismatchReasons: string[];
}

export interface StrategyParityAuditReport {
  schemaVersion: '1.0.0';
  auditedAt: string;
  symbols: string[];
  parityStatus: 'PASS' | 'DRIFT_DETECTED' | 'INSUFFICIENT_SAMPLE';
  sampleCount: number;
  exactMatchCount: number;
  parityAgreementPct: number;
  wilson95Ci: { lowerPct: number; upperPct: number } | null;
  signalMatchRatePct: number;
  directionMatchRatePct: number;
  eligibilityMatchRatePct: number;
  ml4tMatchRatePct: number;
  macroMatchRatePct: number;
  lookAheadInvariantRatePct: number;
  meanAbsScoreDrift: number;
  maxAbsScoreDrift: number;
  observations: ParityBarObservation[];
  notes: string[];
}

const WILSON_Z_95 = 1.959963984540054;

function wilsonPctInterval(
  successes: number,
  sampleSize: number,
): { lowerPct: number; upperPct: number } | null {
  if (sampleSize <= 0) return null;
  const z2 = WILSON_Z_95 ** 2;
  const p = successes / sampleSize;
  const denom = 1 + z2 / sampleSize;
  const center = (p + z2 / (2 * sampleSize)) / denom;
  const margin =
    (WILSON_Z_95 * Math.sqrt((p * (1 - p)) / sampleSize + z2 / (4 * sampleSize ** 2))) /
    denom;
  return {
    lowerPct: Number((Math.max(0, center - margin) * 100).toFixed(2)),
    upperPct: Number((Math.min(1, center + margin) * 100).toFixed(2)),
  };
}

function pct(count: number, total: number): number {
  if (total <= 0) return 0;
  return Number(((count / total) * 100).toFixed(2));
}

function sameEvaluations(a: StockCandidateEvaluation, b: StockCandidateEvaluation): string[] {
  const mismatches: string[] = [];
  if (a.signalPresent !== b.signalPresent || a.activeSetups.length !== b.activeSetups.length) {
    mismatches.push(`signal:${a.activeSetups.length}!=${b.activeSetups.length}`);
  }
  if (a.direction !== b.direction) {
    mismatches.push(`direction:${a.direction}!=${b.direction}`);
  }
  if (a.confluenceScore !== b.confluenceScore) {
    mismatches.push(`confluence:${a.confluenceScore}!=${b.confluenceScore}`);
  }
  if (a.confluenceGrade !== b.confluenceGrade) {
    mismatches.push(`grade:${a.confluenceGrade}!=${b.confluenceGrade}`);
  }
  const ml4tA = a.ml4tProfile?.ml4tScore ?? null;
  const ml4tB = b.ml4tProfile?.ml4tScore ?? null;
  if (ml4tA !== ml4tB) {
    mismatches.push(`ml4t:${ml4tA}!=${ml4tB}`);
  }
  if ((a.macroRegime?.safetyStatus ?? null) !== (b.macroRegime?.safetyStatus ?? null)) {
    mismatches.push(
      `macro:${a.macroRegime?.safetyStatus ?? 'NULL'}!=${b.macroRegime?.safetyStatus ?? 'NULL'}`,
    );
  }
  if (a.eligible !== b.eligible) {
    mismatches.push(`eligible:${a.eligible}!=${b.eligible}`);
  }
  return mismatches;
}

/**
 * Evaluates statistical parity between Backtest (`evaluateBacktestCandidateAtBar`)
 * and Shadow (`evaluateStockCandidatePointInTime` using prefix candles + precomputed point-in-time macro)
 * plus strict anti-look-ahead invariance (passing full future candles with `asOfTimestamp` must match prefix-only).
 */
export function runBacktestShadowParityAudit(params: {
  seriesBySymbol: Array<{
    symbol: string;
    sector?: string;
    candles: Candle[];
  }>;
  macroInputs?: PointInTimeMacroInputs | null;
  minConfluenceScore?: number;
  warmupBars?: number;
  sampleStep?: number;
  maxObservationsPerSymbol?: number;
  minimumRequiredSamples?: number;
  nowMs?: number;
}): StrategyParityAuditReport {
  const auditedAt = new Date(params.nowMs ?? Date.now()).toISOString();
  const warmupBars = Math.max(30, Math.floor(params.warmupBars ?? 60));
  const sampleStep = Math.max(1, Math.floor(params.sampleStep ?? 5));
  const maxObsPerSymbol = Math.max(1, Math.floor(params.maxObservationsPerSymbol ?? 20));
  const minSamples = Math.max(1, Math.floor(params.minimumRequiredSamples ?? 10));
  const minConfluenceScore = params.minConfluenceScore ?? 55;

  const observations: ParityBarObservation[] = [];
  const symbols: string[] = [];

  for (const series of params.seriesBySymbol) {
    const symbol = String(series.symbol || '').trim().toUpperCase();
    if (!symbol) continue;
    symbols.push(symbol);
    const candles = Array.isArray(series.candles) ? series.candles : [];
    if (candles.length <= warmupBars) continue;

    const candidateIndices: number[] = [];
    for (let idx = warmupBars; idx < candles.length; idx += sampleStep) {
      candidateIndices.push(idx);
    }
    const sampled = candidateIndices.slice(-maxObsPerSymbol);

    for (const barIndex of sampled) {
      const prefix = candles.slice(0, barIndex + 1);
      const barTimestamp = Number(prefix[prefix.length - 1].timestamp);

      // 1. Backtest side (prefix-only via evaluateBacktestCandidateAtBar)
      const backtestEval = evaluateBacktestCandidateAtBar({
        symbol,
        sector: series.sector ?? 'ETFs & Index',
        candles,
        barIndex,
        minConfluenceScore,
        macroInputs: params.macroInputs ?? undefined,
      });

      // 2. Shadow side (prefix closed bars + precomputed point-in-time macro <= barTimestamp)
      const precomputedMacroRegime = params.macroInputs
        ? reconstructHistoricalMacroRegime(params.macroInputs, barTimestamp)
        : null;
      const shadowEval = evaluateStockCandidatePointInTime({
        symbol,
        sector: series.sector ?? 'ETFs & Index',
        candles: prefix,
        fetchedAtMs: barTimestamp,
        minConfluenceScore,
        precomputedMacroRegime,
      });

      // 3. Anti-look-ahead test: supply FULL candles (including future bars > barTimestamp)
      // and full macroInputs, clamped only via asOfTimestamp === barTimestamp.
      const asOfFullEval = evaluateStockCandidatePointInTime({
        symbol,
        sector: series.sector ?? 'ETFs & Index',
        candles,
        asOfTimestamp: barTimestamp,
        fetchedAtMs: barTimestamp,
        minConfluenceScore,
        macroInputs: params.macroInputs ?? undefined,
      });

      const mismatchReasons = sameEvaluations(backtestEval, shadowEval);
      const lookAheadMismatches = sameEvaluations(backtestEval, asOfFullEval);
      const lookAheadInvariant = lookAheadMismatches.length === 0;
      if (!lookAheadInvariant) {
        mismatchReasons.push(...lookAheadMismatches.map((m) => `lookahead:${m}`));
      }

      const scoreDelta = Number(
        Math.abs(backtestEval.confluenceScore - shadowEval.confluenceScore).toFixed(4),
      );
      const signalMatched =
        backtestEval.signalPresent === shadowEval.signalPresent &&
        backtestEval.activeSetups.length === shadowEval.activeSetups.length;
      const directionMatched = backtestEval.direction === shadowEval.direction;
      const scoreMatched = scoreDelta === 0 && backtestEval.confluenceGrade === shadowEval.confluenceGrade;
      const ml4tMatched =
        (backtestEval.ml4tProfile?.ml4tScore ?? null) ===
        (shadowEval.ml4tProfile?.ml4tScore ?? null);
      const macroMatched =
        (backtestEval.macroRegime?.safetyStatus ?? null) ===
        (shadowEval.macroRegime?.safetyStatus ?? null);
      const eligibilityMatched = backtestEval.eligible === shadowEval.eligible;
      const fullMatch = mismatchReasons.length === 0;

      observations.push({
        symbol,
        barIndex,
        barDate: backtestEval.evaluatedBarDate,
        barTimestamp,
        backtestScore: backtestEval.confluenceScore,
        shadowScore: shadowEval.confluenceScore,
        scoreDelta,
        backtestGrade: backtestEval.confluenceGrade,
        shadowGrade: shadowEval.confluenceGrade,
        ml4tScore: backtestEval.ml4tProfile?.ml4tScore ?? null,
        shadowMl4tScore: shadowEval.ml4tProfile?.ml4tScore ?? null,
        macroSafety: backtestEval.macroRegime?.safetyStatus ?? null,
        backtestEligible: backtestEval.eligible,
        shadowEligible: shadowEval.eligible,
        signalMatched,
        directionMatched,
        scoreMatched,
        ml4tMatched,
        macroMatched,
        eligibilityMatched,
        lookAheadInvariant,
        fullMatch,
        mismatchReasons,
      });
    }
  }

  const sampleCount = observations.length;
  const exactMatchCount = observations.filter((o) => o.fullMatch).length;
  const parityAgreementPct = pct(exactMatchCount, sampleCount);
  const absDrifts = observations.map((o) => o.scoreDelta);
  const meanAbsScoreDrift =
    absDrifts.length > 0
      ? Number((absDrifts.reduce((acc, v) => acc + v, 0) / absDrifts.length).toFixed(4))
      : 0;
  const maxAbsScoreDrift = absDrifts.length > 0 ? Math.max(...absDrifts) : 0;

  let parityStatus: StrategyParityAuditReport['parityStatus'] = 'PASS';
  if (sampleCount < minSamples) {
    parityStatus = 'INSUFFICIENT_SAMPLE';
  } else if (exactMatchCount < sampleCount || maxAbsScoreDrift > 0) {
    parityStatus = 'DRIFT_DETECTED';
  }

  const notes: string[] = [];
  if (sampleCount < minSamples) {
    notes.push(`Sample count ${sampleCount} is below required minimum ${minSamples}.`);
  }
  if (parityStatus === 'PASS') {
    notes.push(
      `100% Backtest-Shadow parity verified across ${sampleCount} historical point-in-time checkpoints with zero look-ahead leakage.`,
    );
  }

  return {
    schemaVersion: '1.0.0',
    auditedAt,
    symbols,
    parityStatus,
    sampleCount,
    exactMatchCount,
    parityAgreementPct,
    wilson95Ci: wilsonPctInterval(exactMatchCount, sampleCount),
    signalMatchRatePct: pct(observations.filter((o) => o.signalMatched).length, sampleCount),
    directionMatchRatePct: pct(observations.filter((o) => o.directionMatched).length, sampleCount),
    eligibilityMatchRatePct: pct(observations.filter((o) => o.eligibilityMatched).length, sampleCount),
    ml4tMatchRatePct: pct(observations.filter((o) => o.ml4tMatched).length, sampleCount),
    macroMatchRatePct: pct(observations.filter((o) => o.macroMatched).length, sampleCount),
    lookAheadInvariantRatePct: pct(observations.filter((o) => o.lookAheadInvariant).length, sampleCount),
    meanAbsScoreDrift,
    maxAbsScoreDrift,
    observations,
    notes,
  };
}
