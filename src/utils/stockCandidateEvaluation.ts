import {
  calculateIndicators,
  detectDivergences,
  filterActiveDivergences,
  getLatestVolatilityMetrics,
  type Candle,
  type DivergenceSetup,
} from './trullasStrategy.ts';
import {
  evaluateCandidate360Confluence,
  type Candidate360Confluence,
} from './confluenceScoringEngine.ts';

export const STOCK_CANDIDATE_EVALUATOR_VERSION = '1.0.0' as const;

export interface PointInTimeMacroRegime {
  asOfTimestamp: number;
  asOfDate: string;
  source: 'HISTORICAL_OHLCV_POINT_IN_TIME';
  safetyStatus: 'SAFE_RISK_ON' | 'CAUTIOUS' | 'CRASH_DEFENSE';
  allowNewEntries: boolean;
  sizeMultiplier: 1 | 0.5 | 0;
  spyClose: number;
  spySma50: number;
  spyReturn20dPct: number;
  vixClose: number | null;
  creditSpread20Pct: number | null;
  reasons: string[];
}

export interface PointInTimeMacroInputs {
  spyCandles: Candle[];
  vixCandles?: Candle[];
  hygCandles?: Candle[];
  iefCandles?: Candle[];
}

export interface StockCandidateEvaluation {
  evaluatorVersion: typeof STOCK_CANDIDATE_EVALUATOR_VERSION;
  symbol: string;
  sector: string;
  evaluatedBarTimestamp: number;
  evaluatedBarDate: string;
  candleCount: number;
  currentPrice: number;
  atr: number;
  atrPercent: number;
  direction: 'BULLISH' | 'BEARISH';
  signalPresent: boolean;
  activeSetups: DivergenceSetup[];
  confluenceScore: number;
  confluenceGrade: Candidate360Confluence['overallGrade'] | null;
  confidenceTier: Candidate360Confluence['confidenceTier'] | null;
  ml4tProfile: {
    ml4tScore: number;
    alignedCount: number;
    totalEvaluated: number;
    edgeDeltaPts: number;
    evaluatedBarDate: string | null;
  } | null;
  macroRegime: PointInTimeMacroRegime | null;
  eligible: boolean;
  acceptanceReasons: string[];
  rejectionReasons: string[];
  marketItem: {
    symbol: string;
    sector: string;
    currentPrice: number;
    atr: number;
    atrPercent: number;
    setups: DivergenceSetup[];
    fetchedAtMs: number;
    evaluatedBarTimestamp: number;
    evaluatedBarDate: string;
    confluenceScore: number;
  };
  confluenceProfile: {
    symbol: string;
    direction: 'BULLISH' | 'BEARISH';
    overallScore: number | null;
    overallGrade: string | null;
    confidenceTier: string | null;
    ml4tScore: number | null;
    ml4tAlignedCount: number | null;
    ml4tTotalEvaluated: number | null;
    ml4tEdgeDeltaPts: number | null;
    evaluatedBarDate: string | null;
    activeSetupCount: number;
  };
}

function simpleMovingAverage(closes: number[], period: number): number {
  if (closes.length === 0) return 0;
  const slice = closes.slice(-Math.min(period, closes.length));
  return slice.reduce((acc, value) => acc + value, 0) / slice.length;
}

function filterCandlesUpTo(candles: Candle[] | undefined, asOfTimestamp: number): Candle[] {
  if (!Array.isArray(candles)) return [];
  return candles.filter(
    (c) =>
      c &&
      Number.isFinite(Number(c.timestamp)) &&
      Number(c.timestamp) <= asOfTimestamp &&
      Number.isFinite(Number(c.close)) &&
      Number(c.close) > 0,
  );
}

/**
 * Reconstructs Market Health / Macro Regime strictly from historical OHLCV bars
 * observed on or before `asOfTimestamp` (zero live scrapers, zero look-ahead).
 */
export function reconstructHistoricalMacroRegime(
  macroInputs: PointInTimeMacroInputs,
  asOfTimestamp: number,
): PointInTimeMacroRegime | null {
  const spy = filterCandlesUpTo(macroInputs.spyCandles, asOfTimestamp);
  if (spy.length < 20) return null;

  const lastSpy = spy[spy.length - 1];
  const spyCloses = spy.map((c) => Number(c.close));
  const spyClose = spyCloses[spyCloses.length - 1];
  const spySma50 = Number(simpleMovingAverage(spyCloses, 50).toFixed(4));
  const lookback20Idx = Math.max(0, spyCloses.length - 21);
  const spyReturn20dPct = Number(
    (((spyClose - spyCloses[lookback20Idx]) / Math.max(0.01, spyCloses[lookback20Idx])) * 100).toFixed(2),
  );

  const vix = filterCandlesUpTo(macroInputs.vixCandles, asOfTimestamp);
  const vixClose = vix.length > 0 ? Number(vix[vix.length - 1].close) : null;

  const hyg = filterCandlesUpTo(macroInputs.hygCandles, asOfTimestamp);
  const ief = filterCandlesUpTo(macroInputs.iefCandles, asOfTimestamp);
  let creditSpread20Pct: number | null = null;
  if (hyg.length >= 21 && ief.length >= 21) {
    const hygRet =
      ((Number(hyg[hyg.length - 1].close) - Number(hyg[hyg.length - 21].close)) /
        Math.max(0.01, Number(hyg[hyg.length - 21].close))) *
      100;
    const iefRet =
      ((Number(ief[ief.length - 1].close) - Number(ief[ief.length - 21].close)) /
        Math.max(0.01, Number(ief[ief.length - 21].close))) *
      100;
    creditSpread20Pct = Number((hygRet - iefRet).toFixed(2));
  }

  const reasons: string[] = [];
  let safetyStatus: PointInTimeMacroRegime['safetyStatus'] = 'SAFE_RISK_ON';
  let allowNewEntries = true;
  let sizeMultiplier: 1 | 0.5 | 0 = 1;

  if ((vixClose !== null && vixClose >= 30) || spyReturn20dPct <= -8 || (spyClose < spySma50 * 0.96 && spyReturn20dPct <= -4)) {
    safetyStatus = 'CRASH_DEFENSE';
    allowNewEntries = false;
    sizeMultiplier = 0;
    reasons.push('Historical macro stress breach (VIX/SPY drawdown threshold).');
  } else if (
    spyClose < spySma50 ||
    (vixClose !== null && vixClose >= 22) ||
    (creditSpread20Pct !== null && creditSpread20Pct <= -1.5)
  ) {
    safetyStatus = 'CAUTIOUS';
    allowNewEntries = true;
    sizeMultiplier = 0.5;
    reasons.push('Historical macro cautious regime (SPY below 50D SMA or elevated VIX/credit spread).');
  } else {
    reasons.push('Historical macro risk-on regime verified point-in-time.');
  }

  const asOfDate = lastSpy.dateStr || new Date(Number(lastSpy.timestamp)).toISOString().slice(0, 10);
  return {
    asOfTimestamp: Number(lastSpy.timestamp),
    asOfDate,
    source: 'HISTORICAL_OHLCV_POINT_IN_TIME',
    safetyStatus,
    allowNewEntries,
    sizeMultiplier,
    spyClose,
    spySma50,
    spyReturn20dPct,
    vixClose,
    creditSpread20Pct,
    reasons,
  };
}

export interface EvaluateStockCandidateParams {
  symbol: string;
  sector: string;
  candles: Candle[];
  asOfTimestamp?: number;
  fetchedAtMs?: number;
  minConfluenceScore?: number;
  macroInputs?: PointInTimeMacroInputs | null;
  precomputedMacroRegime?: PointInTimeMacroRegime | null;
}

/**
 * Pure deterministic STOCK candidate evaluator shared by Backtest and Shadow.
 * Guarantees exact point-in-time separation between pure OHLCV signals/ML4T
 * and historical macro regime reconstruction.
 */
export function evaluateStockCandidatePointInTime(
  params: EvaluateStockCandidateParams,
): StockCandidateEvaluation {
  const symbol = String(params.symbol || '').trim().toUpperCase();
  const sector = String(params.sector || 'ETFs & Index').trim() || 'ETFs & Index';
  const minConfluenceScore = Math.max(0, Math.min(100, Number(params.minConfluenceScore ?? 55)));

  const rawCandles = Array.isArray(params.candles) ? params.candles : [];
  const lastRawTs = rawCandles.length > 0 ? Number(rawCandles[rawCandles.length - 1].timestamp) : 0;
  const asOfTimestamp = params.asOfTimestamp ?? lastRawTs;
  const candles = filterCandlesUpTo(rawCandles, asOfTimestamp);

  if (candles.length < 30) {
    throw new Error(`INSUFFICIENT_CANDLES for ${symbol}: expected >= 30, got ${candles.length}.`);
  }

  const last = candles[candles.length - 1];
  const evaluatedBarTimestamp = Number(last.timestamp);
  const evaluatedBarDate = last.dateStr || new Date(evaluatedBarTimestamp).toISOString().slice(0, 10);
  const fetchedAtMs = params.fetchedAtMs ?? evaluatedBarTimestamp;

  // 1. Pure OHLCV layer: indicators, divergences, Confluence 360°, causal ML4T 1D
  const indicators = calculateIndicators(candles);
  const rawSetups = filterActiveDivergences(detectDivergences(symbol, '1d', indicators), candles);
  const volatility = getLatestVolatilityMetrics(candles, 14);
  const direction: 'BULLISH' | 'BEARISH' = String(rawSetups[0]?.type || '').toUpperCase().includes('BEAR')
    ? 'BEARISH'
    : 'BULLISH';

  const confluence = evaluateCandidate360Confluence(symbol, candles, direction, {
    matchingSetup: rawSetups[0] ?? null,
  });

  const setups = rawSetups.map((setup) => {
    const setupIsSameDir =
      (direction === 'BULLISH' && String(setup.type || '').toUpperCase().includes('BULLISH')) ||
      (direction === 'BEARISH' && String(setup.type || '').toUpperCase().includes('BEARISH'));
    if (!confluence || !setupIsSameDir) return setup;
    return {
      ...setup,
      qualityScore: confluence.overallScore,
    };
  });

  // 2. Point-in-time Macro overlay (strictly <= evaluatedBarTimestamp; never future)
  let macroRegime: PointInTimeMacroRegime | null = null;
  if (params.precomputedMacroRegime) {
    if (params.precomputedMacroRegime.asOfTimestamp > evaluatedBarTimestamp) {
      throw new Error('LOOKAHEAD_MACRO_VIOLATION: Macro regime timestamp exceeds candidate bar timestamp.');
    }
    macroRegime = params.precomputedMacroRegime;
  } else if (params.macroInputs) {
    macroRegime = reconstructHistoricalMacroRegime(params.macroInputs, evaluatedBarTimestamp);
  }

  const confluenceScore = confluence?.overallScore ?? 0;
  const acceptanceReasons: string[] = [];
  const rejectionReasons: string[] = [];

  if (setups.length === 0) {
    rejectionReasons.push('NO_ACTIVE_DIVERGENCE_SETUP');
  } else {
    acceptanceReasons.push(`ACTIVE_SETUPS_${setups.length}`);
  }

  if (confluenceScore < minConfluenceScore) {
    rejectionReasons.push(`CONFLUENCE_BELOW_THRESHOLD_${confluenceScore}_LT_${minConfluenceScore}`);
  } else {
    acceptanceReasons.push(`CONFLUENCE_PASS_${confluenceScore}_GRADE_${confluence?.overallGrade ?? 'NA'}`);
  }

  if (macroRegime && !macroRegime.allowNewEntries) {
    rejectionReasons.push(`MACRO_REGIME_BLOCKED_${macroRegime.safetyStatus}`);
  } else if (macroRegime) {
    acceptanceReasons.push(`MACRO_REGIME_${macroRegime.safetyStatus}`);
  }

  const eligible = rejectionReasons.length === 0;

  const ml4tProfile = confluence?.ml4tProfile
    ? {
        ml4tScore: confluence.ml4tProfile.ml4tScore,
        alignedCount: confluence.ml4tProfile.alignedCount,
        totalEvaluated: confluence.ml4tProfile.totalEvaluated,
        edgeDeltaPts: confluence.ml4tProfile.edgeDeltaPts,
        evaluatedBarDate: confluence.ml4tProfile.evaluatedBarDate,
      }
    : null;

  return {
    evaluatorVersion: STOCK_CANDIDATE_EVALUATOR_VERSION,
    symbol,
    sector,
    evaluatedBarTimestamp,
    evaluatedBarDate,
    candleCount: candles.length,
    currentPrice: Number(last.close),
    atr: volatility.atr,
    atrPercent: volatility.atrPercent,
    direction,
    signalPresent: setups.length > 0,
    activeSetups: setups,
    confluenceScore,
    confluenceGrade: confluence?.overallGrade ?? null,
    confidenceTier: confluence?.confidenceTier ?? null,
    ml4tProfile,
    macroRegime,
    eligible,
    acceptanceReasons,
    rejectionReasons,
    marketItem: {
      symbol,
      sector,
      currentPrice: Number(last.close),
      atr: volatility.atr,
      atrPercent: volatility.atrPercent,
      setups,
      fetchedAtMs,
      evaluatedBarTimestamp,
      evaluatedBarDate,
      confluenceScore,
    },
    confluenceProfile: {
      symbol,
      direction,
      overallScore: confluence?.overallScore ?? null,
      overallGrade: confluence?.overallGrade ?? null,
      confidenceTier: confluence?.confidenceTier ?? null,
      ml4tScore: ml4tProfile?.ml4tScore ?? null,
      ml4tAlignedCount: ml4tProfile?.alignedCount ?? null,
      ml4tTotalEvaluated: ml4tProfile?.totalEvaluated ?? null,
      ml4tEdgeDeltaPts: ml4tProfile?.edgeDeltaPts ?? null,
      evaluatedBarDate: ml4tProfile?.evaluatedBarDate ?? null,
      activeSetupCount: setups.length,
    },
  };
}
