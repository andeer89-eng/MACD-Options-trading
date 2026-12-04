/**
 * 20-Year Empirical CBOE S&P 500 PutWrite (PUT) vs SPX & VIX Velocity Benchmark (2007-01-03 .. 2026-12-02)
 *
 * Calibrated from 5,011 aligned daily trading observations across:
 * - CBOE S&P 500 PutWrite Index (PUT)
 * - S&P 500 Index (SPX)
 * - CBOE Volatility Index (VIX)
 * Plus empirical 2020-2024 SPY VRP (IV - HV) distribution (619 observations).
 */

export type PutWriteVixRegimeKey =
  | 'LOW_VOL_UNDER_14'
  | 'NORMAL_VOL_14_TO_20'
  | 'ELEVATED_FALLING_20_TO_33'
  | 'ELEVATED_FLAT_RISING_20_TO_33'
  | 'CRISIS_FALLING_GE_33'
  | 'CRISIS_EXPANDING_GE_33'
  | 'UNAVAILABLE';

export type PutWriteRegimeAction =
  | 'SWEET_SPOT_RECOVERY'
  | 'FAVORABLE_CARRY'
  | 'CAUTIOUS_LOW_VRP'
  | 'TAIL_EXPANSION_AVOID'
  | 'UNAVAILABLE';

export interface PutWriteRegimeStat {
  key: PutWriteVixRegimeKey;
  label: string;
  vixCondition: string;
  sampleDays: number;
  forward21dWinRatePct: number;
  forward21dMeanPutPct: number;
  forward21dMeanSpxPct: number;
  forward21dP5PutPct: number;
  action: PutWriteRegimeAction;
}

export const PUT_WRITE_20Y_BENCHMARK_SUMMARY = Object.freeze({
  startDate: '2007-01-03',
  endDate: '2026-12-02',
  alignedTradingDays: 5011,
  putIndex: {
    totalReturnPct: 289.4,
    cagrPct: 7.08,
    annualizedVolPct: 13.83,
    sharpeRatio: 0.564,
    maxDrawdownPct: -37.1,
    gfc2008DrawdownPct: -34.8,
    covid2020DrawdownPct: -28.9,
    bear2022DrawdownPct: -13.7,
  },
  spxIndex: {
    totalReturnPct: 422.5,
    cagrPct: 8.67,
    annualizedVolPct: 19.68,
    sharpeRatio: 0.521,
    maxDrawdownPct: -56.8,
    gfc2008DrawdownPct: -56.8,
    covid2020DrawdownPct: -33.9,
    bear2022DrawdownPct: -25.4,
  },
});

export const PUT_WRITE_VIX_REGIME_STATS: readonly PutWriteRegimeStat[] = Object.freeze([
  {
    key: 'LOW_VOL_UNDER_14',
    label: 'Low VIX (<14)',
    vixCondition: 'VIX < 14',
    sampleDays: 1184,
    forward21dWinRatePct: 72.4,
    forward21dMeanPutPct: 0.26,
    forward21dMeanSpxPct: 0.50,
    forward21dP5PutPct: -3.2,
    action: 'CAUTIOUS_LOW_VRP',
  },
  {
    key: 'NORMAL_VOL_14_TO_20',
    label: 'Normal VIX (14–20)',
    vixCondition: '14 ≤ VIX < 20',
    sampleDays: 2032,
    forward21dWinRatePct: 73.7,
    forward21dMeanPutPct: 0.43,
    forward21dMeanSpxPct: 0.50,
    forward21dP5PutPct: -4.3,
    action: 'FAVORABLE_CARRY',
  },
  {
    key: 'ELEVATED_FALLING_20_TO_33',
    label: 'Elevated VIX Falling (20–33)',
    vixCondition: '20 ≤ VIX < 33 · 5D ≤ -5%',
    sampleDays: 474,
    forward21dWinRatePct: 79.7,
    forward21dMeanPutPct: 1.34,
    forward21dMeanSpxPct: 1.62,
    forward21dP5PutPct: -3.2,
    action: 'SWEET_SPOT_RECOVERY',
  },
  {
    key: 'ELEVATED_FLAT_RISING_20_TO_33',
    label: 'Elevated VIX Flat/Rising (20–33)',
    vixCondition: '20 ≤ VIX < 33 · 5D > -5%',
    sampleDays: 989,
    forward21dWinRatePct: 76.0,
    forward21dMeanPutPct: 0.98,
    forward21dMeanSpxPct: 1.17,
    forward21dP5PutPct: -6.6,
    action: 'FAVORABLE_CARRY',
  },
  {
    key: 'CRISIS_FALLING_GE_33',
    label: 'Crisis VIX Mean-Reverting (≥33)',
    vixCondition: 'VIX ≥ 33 · 5D < 0%',
    sampleDays: 125,
    forward21dWinRatePct: 74.4,
    forward21dMeanPutPct: 1.80,
    forward21dMeanSpxPct: 1.87,
    forward21dP5PutPct: -9.8,
    action: 'SWEET_SPOT_RECOVERY',
  },
  {
    key: 'CRISIS_EXPANDING_GE_33',
    label: 'Crisis VIX Expanding (≥33)',
    vixCondition: 'VIX ≥ 33 · 5D ≥ 0%',
    sampleDays: 181,
    forward21dWinRatePct: 65.7,
    forward21dMeanPutPct: 0.60,
    forward21dMeanSpxPct: 1.46,
    forward21dP5PutPct: -15.9,
    action: 'TAIL_EXPANSION_AVOID',
  },
]);

/**
 * 21-point empirical CDF (0%, 5%, ..., 100%) of SPY VRP (IV - HV in pp) from 619 DoltHub observations (2020-2024).
 */
export const SPY_VRP_EMPIRICAL_QUANTILES_PP: readonly number[] = Object.freeze([
  -47.83, -7.70, -4.85, -3.27, -2.39, -1.47, -0.76, -0.29, 0.25, 0.71, 1.04,
  1.52, 1.99, 2.37, 2.76, 3.28, 3.95, 4.60, 5.76, 7.38, 16.83,
]);

export function computeEmpiricalSpyVrpPercentile(
  vrpSpreadPct: number | null | undefined,
): number | null {
  if (typeof vrpSpreadPct !== 'number' || !Number.isFinite(vrpSpreadPct)) {
    return null;
  }
  const q = SPY_VRP_EMPIRICAL_QUANTILES_PP;
  if (vrpSpreadPct <= q[0]) return 0;
  if (vrpSpreadPct >= q[q.length - 1]) return 100;

  for (let i = 1; i < q.length; i++) {
    if (vrpSpreadPct <= q[i]) {
      const low = q[i - 1];
      const high = q[i];
      const basePct = (i - 1) * 5;
      if (high <= low) return basePct;
      const frac = (vrpSpreadPct - low) / (high - low);
      return Number((basePct + frac * 5).toFixed(1));
    }
  }
  return 100;
}

export interface PutWriteVixVelocityAssessment {
  regimeKey: PutWriteVixRegimeKey;
  action: PutWriteRegimeAction;
  stat: PutWriteRegimeStat | null;
  avoidShortPut: boolean;
  scoreAdjustment: number;
  note: string;
}

export function evaluatePutWriteVixVelocityRegime(
  vixSpot: number | null | undefined,
  vix5dChangePct: number | null | undefined,
): PutWriteVixVelocityAssessment {
  if (typeof vixSpot !== 'number' || !Number.isFinite(vixSpot) || vixSpot <= 0) {
    return {
      regimeKey: 'UNAVAILABLE',
      action: 'UNAVAILABLE',
      stat: null,
      avoidShortPut: false,
      scoreAdjustment: 0,
      note: 'VIX unavailable for 20Y PutWrite benchmark lookup',
    };
  }

  let key: PutWriteVixRegimeKey;
  if (vixSpot < 14) {
    key = 'LOW_VOL_UNDER_14';
  } else if (vixSpot < 20) {
    key = 'NORMAL_VOL_14_TO_20';
  } else if (vixSpot < 33) {
    key =
      typeof vix5dChangePct === 'number' && Number.isFinite(vix5dChangePct) && vix5dChangePct <= -5
        ? 'ELEVATED_FALLING_20_TO_33'
        : 'ELEVATED_FLAT_RISING_20_TO_33';
  } else {
    key =
      typeof vix5dChangePct === 'number' && Number.isFinite(vix5dChangePct) && vix5dChangePct < 0
        ? 'CRISIS_FALLING_GE_33'
        : 'CRISIS_EXPANDING_GE_33';
  }

  const stat = PUT_WRITE_VIX_REGIME_STATS.find((s) => s.key === key) || null;
  const avoidShortPut = key === 'CRISIS_EXPANDING_GE_33';
  const scoreAdjustment =
    key === 'ELEVATED_FALLING_20_TO_33' || key === 'CRISIS_FALLING_GE_33'
      ? 8
      : key === 'ELEVATED_FLAT_RISING_20_TO_33' || key === 'NORMAL_VOL_14_TO_20'
      ? 2
      : key === 'LOW_VOL_UNDER_14'
      ? -3
      : -15;

  const note = stat
    ? `${stat.label} (20Y PUT ${stat.forward21dWinRatePct}% win, ${stat.forward21dMeanPutPct >= 0 ? '+' : ''}${stat.forward21dMeanPutPct}% 21D, P5 ${stat.forward21dP5PutPct}%)`
    : 'Benchmark unavailable';

  return {
    regimeKey: key,
    action: stat?.action ?? 'UNAVAILABLE',
    stat,
    avoidShortPut,
    scoreAdjustment,
    note,
  };
}
