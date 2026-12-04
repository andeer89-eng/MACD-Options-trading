/**
 * Real-Time Variance Risk Premium (VRP = IV - HV) & Volatility Regime Engine
 *
 * Computes annualized realized volatility (HV20 / HV30) directly from OHLC daily bars
 * and pairs it with live OPRA Implied Volatility and 36-year VIX historical context
 * to filter mispriced option entries and rank Short Put vs Long Option selection.
 */

import {
  classifyVixHistoricalRegime,
  computeVixHistoricalPercentile,
  type VixHistoricalRegime,
} from './vixHistoricalBaseline.ts';
export { computeVixHistoricalPercentile };
import {
  computeEmpiricalSpyVrpPercentile,
  evaluatePutWriteVixVelocityRegime,
  type PutWriteVixRegimeKey,
} from './putWriteHistoricalBenchmark.ts';

export type VrpRegime = 'VRP_RICH' | 'VRP_FAIR' | 'VRP_CHEAP' | 'UNAVAILABLE';

/** Delayed/after-hours feeds occasionally emit near-zero 0.x% IV placeholders; reject below 3%. */
export const MIN_VALID_IMPLIED_VOL_PCT = 3.0;

export interface OptionVrpAssessment {
  impliedVolPct: number | null;
  realizedVol30dPct: number | null;
  vrpSpreadPct: number | null; // IV - HV30 in percentage points
  ivHvRatio: number | null; // IV / HV30
  vrpHistoricalPercentile: number | null; // Percentile vs 619-day SPY VRP CDF (2020-2024)
  vrpRegime: VrpRegime;
  vixHistoricalPercentile: number | null;
  vixHistoricalRegime: VixHistoricalRegime;
  putWriteRegimeKey: PutWriteVixRegimeKey;
  preferredModeInBoth: 'SELL_PUT' | 'BUY_LONG' | 'NEUTRAL';
  shortPutEligible: boolean;
  shortPutNote: string;
  longBuyEligible: boolean;
  longBuyNote: string;
  scoreBonusForShortPut: number;
  scoreBonusForLongBuy: number;
}

/**
 * Computes annualized close-to-close realized historical volatility in percent (e.g. 22.4).
 */
export function computeAnnualizedHistoricalVolPct(
  candles: Array<{ close: number }> | null | undefined,
  lookbackBars: number = 30,
): number | null {
  if (!Array.isArray(candles) || candles.length < 6) return null;
  const slice = candles.slice(-(Math.max(6, lookbackBars + 1)));
  const logReturns: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    const prev = slice[i - 1]?.close;
    const curr = slice[i]?.close;
    if (
      typeof prev === 'number' &&
      Number.isFinite(prev) &&
      prev > 0 &&
      typeof curr === 'number' &&
      Number.isFinite(curr) &&
      curr > 0
    ) {
      logReturns.push(Math.log(curr / prev));
    }
  }
  if (logReturns.length < 5) return null;

  const mean = logReturns.reduce((s, r) => s + r, 0) / logReturns.length;
  const variance =
    logReturns.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, logReturns.length - 1);
  const annVolPct = Math.sqrt(Math.max(0, variance)) * Math.sqrt(252) * 100;
  if (!Number.isFinite(annVolPct) || annVolPct <= 0) return null;
  return Number(Math.min(250, Math.max(1, annVolPct)).toFixed(1));
}

export function classifyVrpRegime(
  vrpSpreadPct: number | null,
  ivHvRatio: number | null,
): VrpRegime {
  if (vrpSpreadPct === null || ivHvRatio === null) return 'UNAVAILABLE';
  if (vrpSpreadPct >= 3.0 || ivHvRatio >= 1.15) return 'VRP_RICH';
  if (vrpSpreadPct <= -3.0 || ivHvRatio <= 0.85) return 'VRP_CHEAP';
  return 'VRP_FAIR';
}

/**
 * Evaluates live option IV against realized underlying volatility (HV30), 36-year VIX history,
 * and 20-year CBOE PUT VIX-velocity regimes.
 * Accepts impliedVolatility in decimal (e.g. 0.24) OR percent (automatically normalized if > 3.5).
 */
export function evaluateOptionVrpSignal(params: {
  impliedVolatility: number | null | undefined;
  candles?: Array<{ close: number }> | null;
  hv30PctOverride?: number | null;
  vixSpot?: number | null;
  vix5dChangePct?: number | null;
}): OptionVrpAssessment {
  const rawIv = params.impliedVolatility;
  let impliedVolPct: number | null = null;
  if (typeof rawIv === 'number' && Number.isFinite(rawIv) && rawIv > 0) {
    const normalizedPct = Number((rawIv > 3.5 ? rawIv : rawIv * 100).toFixed(1));
    if (normalizedPct >= MIN_VALID_IMPLIED_VOL_PCT) {
      impliedVolPct = normalizedPct;
    }
  }

  const realizedVol30dPct =
    typeof params.hv30PctOverride === 'number' &&
    Number.isFinite(params.hv30PctOverride) &&
    params.hv30PctOverride > 0
      ? Number(params.hv30PctOverride.toFixed(1))
      : computeAnnualizedHistoricalVolPct(params.candles, 30);

  const vixHistoricalPercentile = computeVixHistoricalPercentile(params.vixSpot);
  const vixHistoricalRegime = classifyVixHistoricalRegime(vixHistoricalPercentile);
  const putWriteBenchmark = evaluatePutWriteVixVelocityRegime(params.vixSpot, params.vix5dChangePct);

  if (impliedVolPct === null || realizedVol30dPct === null || realizedVol30dPct <= 0) {
    const fallbackPreferred: OptionVrpAssessment['preferredModeInBoth'] =
      putWriteBenchmark.avoidShortPut
        ? 'BUY_LONG'
        : putWriteBenchmark.action === 'SWEET_SPOT_RECOVERY' ||
          (vixHistoricalPercentile !== null && vixHistoricalPercentile >= 75)
        ? 'SELL_PUT'
        : vixHistoricalPercentile !== null && vixHistoricalPercentile <= 20
        ? 'BUY_LONG'
        : 'NEUTRAL';

    return {
      impliedVolPct,
      realizedVol30dPct,
      vrpSpreadPct: null,
      ivHvRatio: null,
      vrpHistoricalPercentile: null,
      vrpRegime: 'UNAVAILABLE',
      vixHistoricalPercentile,
      vixHistoricalRegime,
      putWriteRegimeKey: putWriteBenchmark.regimeKey,
      preferredModeInBoth: fallbackPreferred,
      shortPutEligible: !putWriteBenchmark.avoidShortPut,
      shortPutNote: putWriteBenchmark.avoidShortPut
        ? `Deferred short put: ${putWriteBenchmark.note}`
        : 'VRP unavailable (passing on delta & structural gates)',
      longBuyEligible: true,
      longBuyNote: 'VRP unavailable (passing on trend & spread gates)',
      scoreBonusForShortPut: putWriteBenchmark.scoreAdjustment,
      scoreBonusForLongBuy: 0,
    };
  }

  const vrpSpreadPct = Number((impliedVolPct - realizedVol30dPct).toFixed(1));
  const ivHvRatio = Number((impliedVolPct / realizedVol30dPct).toFixed(2));
  const vrpHistoricalPercentile = computeEmpiricalSpyVrpPercentile(vrpSpreadPct);
  const vrpRegime = classifyVrpRegime(vrpSpreadPct, ivHvRatio);

  // Guard Short Puts when selling materially underpriced tail risk (HV far exceeds IV, <= P5 SPY empirical)
  // OR when VIX is in Top-5% Crisis Expanding regime (20Y CBOE PUT P5 tail loss -15.9%)
  const severelyUnderpricedVol = ivHvRatio < 0.72 && vrpSpreadPct <= -7.0 && realizedVol30dPct >= 14;
  const shortPutEligible = !severelyUnderpricedVol && !putWriteBenchmark.avoidShortPut;

  // Guard Long Calls/Puts ONLY against extreme IV-crush premium traps
  const extremeIvCrushTrap = ivHvRatio >= 1.85 && vrpSpreadPct >= 22.0;

  let preferredModeInBoth: OptionVrpAssessment['preferredModeInBoth'] = 'NEUTRAL';
  if (putWriteBenchmark.avoidShortPut) {
    preferredModeInBoth = 'BUY_LONG';
  } else if (vrpSpreadPct >= 3.0 || ivHvRatio >= 1.15) {
    preferredModeInBoth = 'SELL_PUT';
  } else if (vrpSpreadPct <= -2.0 || ivHvRatio <= 0.90) {
    preferredModeInBoth = 'BUY_LONG';
  } else if (
    putWriteBenchmark.action === 'SWEET_SPOT_RECOVERY' ||
    (vixHistoricalPercentile !== null && vixHistoricalPercentile >= 78)
  ) {
    preferredModeInBoth = 'SELL_PUT';
  } else if (vixHistoricalPercentile !== null && vixHistoricalPercentile <= 20) {
    preferredModeInBoth = 'BUY_LONG';
  }

  const baseShortPutBonus =
    vrpRegime === 'VRP_RICH'
      ? Math.min(25, Math.max(5, Math.round(vrpSpreadPct * 1.5)))
      : vrpRegime === 'VRP_FAIR'
      ? 2
      : -10;
  const scoreBonusForShortPut = baseShortPutBonus + putWriteBenchmark.scoreAdjustment;

  const scoreBonusForLongBuy =
    vrpRegime === 'VRP_CHEAP'
      ? 15
      : vrpRegime === 'VRP_FAIR'
      ? 5
      : Math.max(-25, Math.min(0, Math.round(-vrpSpreadPct)));

  const shortPutNote = putWriteBenchmark.avoidShortPut
    ? `Deferred short put: ${putWriteBenchmark.note}`
    : severelyUnderpricedVol
    ? `Skipped underpriced vol (IV ${impliedVolPct}% < HV30 ${realizedVol30dPct}%, VRP ${vrpSpreadPct}pp)`
    : `VRP ${vrpSpreadPct >= 0 ? '+' : ''}${vrpSpreadPct}pp (IV ${impliedVolPct}% / HV ${realizedVol30dPct}%, ${ivHvRatio.toFixed(2)}x${
        putWriteBenchmark.action === 'SWEET_SPOT_RECOVERY' ? ' · 20Y VIX Sweet Spot' : ''
      })`;

  return {
    impliedVolPct,
    realizedVol30dPct,
    vrpSpreadPct,
    ivHvRatio,
    vrpHistoricalPercentile,
    vrpRegime,
    vixHistoricalPercentile,
    vixHistoricalRegime,
    putWriteRegimeKey: putWriteBenchmark.regimeKey,
    preferredModeInBoth,
    shortPutEligible,
    shortPutNote,
    longBuyEligible: !extremeIvCrushTrap,
    longBuyNote: extremeIvCrushTrap
      ? `Avoided extreme IV crush risk (IV ${impliedVolPct}% vs HV30 ${realizedVol30dPct}%, ${ivHvRatio.toFixed(2)}x)`
      : `VRP ${vrpSpreadPct >= 0 ? '+' : ''}${vrpSpreadPct}pp (${ivHvRatio.toFixed(2)}x IV/HV)`,
    scoreBonusForShortPut,
    scoreBonusForLongBuy,
  };
}

export interface DynamicDteCalibration {
  minDte: number;
  maxDte: number;
  ivRankPct: number | null;
  vrpSpreadPct: number | null;
  regimeTag: 'HIGH_IV_FAST_THETA' | 'BALANCED_IV' | 'LOW_IV_EXTENDED';
  label: string;
  rationale: string;
}

/**
 * Calibrates the target [minDte, maxDte] window dynamically based on live IV Rank
 * (36-year VIX historical percentile / empirical SPY VRP percentile) and live VRP spread.
 *
 * - Credit strategies (SHORT_PUT / CREDIT_SPREAD):
 *   * High IV Rank (>= 70%) or Rich VRP (>= +3pp): shorter front-end sweet spot (5–14 DTE)
 *     to capture steep theta decay & mean-reversion without extended tail duration.
 *   * Moderate IV Rank (35–70%) / Fair VRP: balanced bi-weekly window (7–21 DTE).
 *   * Low IV Rank (< 35%) or Cheap VRP (<= -2pp): extend DTE (14–30 DTE) so credit spreads
 *     preserve >= 12-15% credit-to-width without moving strikes dangerously close to spot.
 * - Long directional strategies (LONG_DIRECTIONAL):
 *   * Low IV / Cheap VRP: longer 21–42 DTE to minimize daily theta bleed.
 *   * Normal IV: 14–35 DTE.
 *   * High IV / Rich VRP: tighter 7–21 DTE to curb vega crush risk.
 */
export function calibrateTargetDteFromVolatility(params: {
  baseMinDte: number;
  strategyIntent: 'SHORT_PUT' | 'CREDIT_SPREAD' | 'LONG_DIRECTIONAL';
  vrpAssessment?: Pick<
    OptionVrpAssessment,
    'vrpRegime' | 'vrpSpreadPct' | 'vixHistoricalPercentile' | 'vrpHistoricalPercentile'
  > | null;
  vixSpot?: number | null;
}): DynamicDteCalibration {
  const baseMin = Math.max(4, Math.min(21, Math.round(Number(params.baseMinDte) || 5)));
  const vrp = params.vrpAssessment;
  const fallbackVixPct = computeVixHistoricalPercentile(params.vixSpot);
  const vixPct = vrp?.vixHistoricalPercentile ?? fallbackVixPct;
  const vrpPct = vrp?.vrpHistoricalPercentile ?? null;
  const ivRankPct =
    vixPct !== null && vrpPct !== null
      ? Number((0.6 * vixPct + 0.4 * vrpPct).toFixed(1))
      : vixPct ?? vrpPct;
  const vrpSpread = vrp?.vrpSpreadPct ?? null;

  const isHighVol =
    vrp?.vrpRegime === 'VRP_RICH' ||
    (ivRankPct !== null && ivRankPct >= 70) ||
    (vrpSpread !== null && vrpSpread >= 3.0);
  const isLowVol =
    vrp?.vrpRegime === 'VRP_CHEAP' ||
    (ivRankPct !== null && ivRankPct < 35) ||
    (vrpSpread !== null && vrpSpread <= -2.0);

  if (params.strategyIntent === 'LONG_DIRECTIONAL') {
    if (isLowVol) {
      return {
        minDte: 21,
        maxDte: 42,
        ivRankPct,
        vrpSpreadPct: vrpSpread,
        regimeTag: 'LOW_IV_EXTENDED',
        label: '21–42 DTE (Low IV Convexity)',
        rationale: `Low IV Rank (${ivRankPct ?? 'N/A'}%) / Cheap VRP: extended 21–42 DTE reduces daily theta drag on directional longs.`,
      };
    }
    if (isHighVol) {
      return {
        minDte: 7,
        maxDte: 21,
        ivRankPct,
        vrpSpreadPct: vrpSpread,
        regimeTag: 'HIGH_IV_FAST_THETA',
        label: '7–21 DTE (High IV Controlled Vega)',
        rationale: `Elevated IV Rank (${ivRankPct ?? 'N/A'}%): shorter 7–21 DTE limits vega crush exposure on long entries.`,
      };
    }
    return {
      minDte: 14,
      maxDte: 35,
      ivRankPct,
      vrpSpreadPct: vrpSpread,
      regimeTag: 'BALANCED_IV',
      label: '14–35 DTE (Standard Swing)',
      rationale: `Balanced IV environment (${ivRankPct ?? 'N/A'}%): standard 14–35 DTE directional window.`,
    };
  }

  // Credit strategies: SHORT_PUT / CREDIT_SPREAD
  if (isHighVol) {
    const minDte = Math.max(4, Math.min(10, baseMin));
    const maxDte = Math.max(minDte + 7, Math.min(16, minDte + 9));
    return {
      minDte,
      maxDte,
      ivRankPct,
      vrpSpreadPct: vrpSpread,
      regimeTag: 'HIGH_IV_FAST_THETA',
      label: `${minDte}–${maxDte} DTE (Rich VRP Theta Harvest)`,
      rationale: `Elevated IV Rank (${ivRankPct ?? 'N/A'}%${vrpSpread !== null ? `, VRP ${vrpSpread >= 0 ? '+' : ''}${vrpSpread}pp` : ''}): tightened to ${minDte}–${maxDte} DTE for rapid theta capture & lower duration exposure.`,
    };
  }

  if (isLowVol) {
    const minDte = Math.max(baseMin, 14);
    const maxDte = minDte + 16;
    return {
      minDte,
      maxDte,
      ivRankPct,
      vrpSpreadPct: vrpSpread,
      regimeTag: 'LOW_IV_EXTENDED',
      label: `${minDte}–${maxDte} DTE (Low IV Credit Support)`,
      rationale: `Compressed IV Rank (${ivRankPct ?? 'N/A'}%${vrpSpread !== null ? `, VRP ${vrpSpread}pp` : ''}): extended to ${minDte}–${maxDte} DTE so OTM credit spreads collect viable premium.`,
    };
  }

  const minDte = Math.max(baseMin, 7);
  const maxDte = minDte + 14;
  return {
    minDte,
    maxDte,
    ivRankPct,
    vrpSpreadPct: vrpSpread,
    regimeTag: 'BALANCED_IV',
    label: `${minDte}–${maxDte} DTE (Balanced Credit)`,
    rationale: `Neutral IV Rank (${ivRankPct ?? 'N/A'}%): balanced ${minDte}–${maxDte} DTE credit decay corridor.`,
  };
}

