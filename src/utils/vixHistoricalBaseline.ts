/**
 * 36-Year Empirical CBOE VIX Historical Regime Baseline (1990-01-02 to 2026-12-02)
 *
 * Calibrated from 9,329 trading days of sanitized daily VIX CLOSE values
 * (historical intraday OPEN/HIGH/LOW ticks with vendor anomalies excluded).
 */

export type VixHistoricalRegime =
  | 'COMPRESSED_BOTTOM_QUARTILE'
  | 'NORMAL_MEDIAN'
  | 'ELEVATED_TOP_QUARTILE'
  | 'STRESS_TOP_DECILE'
  | 'TAIL_CRISIS_TOP_5PCT'
  | 'UNAVAILABLE';

export const VIX_HISTORICAL_META = Object.freeze({
  sampleCount: 9329,
  startDate: '1990-01-02',
  endDate: '2026-12-02',
  meanClose: 19.43,
  medianClose: 17.58,
  p25Close: 14.01,
  p75Close: 22.68,
  p90Close: 28.48,
  p95Close: 32.88,
  p99Close: 46.7,
  minClose: 9.14,
  maxClose: 82.69,
});

/**
 * 101-point empirical CDF breakpoints (P0..P100) across 1990-01-02 .. 2026-12-02 VIX CLOSE series.
 */
export const VIX_HISTORICAL_QUANTILES_1990_2026: readonly number[] = Object.freeze([
  9.14, 10.16, 10.65, 11.05, 11.26, 11.44, 11.58, 11.74, 11.91, 12.05,
  12.18, 12.29, 12.41, 12.52, 12.65, 12.76, 12.87, 13.0, 13.12, 13.23,
  13.35, 13.47, 13.59, 13.74, 13.87, 14.01, 14.17, 14.32, 14.48, 14.61,
  14.74, 14.87, 15.02, 15.17, 15.33, 15.46, 15.6, 15.76, 15.9, 16.02,
  16.14, 16.28, 16.4, 16.52, 16.66, 16.78, 16.93, 17.08, 17.24, 17.4,
  17.58, 17.74, 17.9, 18.08, 18.29, 18.47, 18.63, 18.82, 19.03, 19.22,
  19.42, 19.58, 19.78, 19.99, 20.2, 20.44, 20.63, 20.81, 21.05, 21.23,
  21.48, 21.68, 21.94, 22.19, 22.46, 22.68, 22.92, 23.23, 23.54, 23.87,
  24.16, 24.42, 24.76, 25.07, 25.5, 25.88, 26.26, 26.81, 27.43, 27.92,
  28.48, 29.11, 29.94, 30.77, 31.67, 32.88, 34.51, 36.91, 40.93, 46.7,
  82.69,
]);

/**
 * Returns the 36-year empirical percentile rank (0..100) of a spot VIX value
 * via piecewise-linear interpolation over the 1990-2026 CLOSE CDF.
 */
export function computeVixHistoricalPercentile(vixClose: number | null | undefined): number | null {
  if (typeof vixClose !== 'number' || !Number.isFinite(vixClose) || vixClose <= 0) {
    return null;
  }
  const q = VIX_HISTORICAL_QUANTILES_1990_2026;
  if (vixClose <= q[0]) return 0;
  if (vixClose >= q[q.length - 1]) return 100;

  for (let i = 1; i < q.length; i++) {
    if (vixClose <= q[i]) {
      const low = q[i - 1];
      const high = q[i];
      if (high <= low) return Number(i.toFixed(1));
      const frac = (vixClose - low) / (high - low);
      return Number(((i - 1) + frac).toFixed(1));
    }
  }
  return 100;
}

export function classifyVixHistoricalRegime(
  percentile: number | null | undefined,
): VixHistoricalRegime {
  if (typeof percentile !== 'number' || !Number.isFinite(percentile)) {
    return 'UNAVAILABLE';
  }
  if (percentile < 25) return 'COMPRESSED_BOTTOM_QUARTILE';
  if (percentile < 75) return 'NORMAL_MEDIAN';
  if (percentile < 90) return 'ELEVATED_TOP_QUARTILE';
  if (percentile < 95) return 'STRESS_TOP_DECILE';
  return 'TAIL_CRISIS_TOP_5PCT';
}

export function formatVixHistoricalRegimeLabel(regime: VixHistoricalRegime): string {
  switch (regime) {
    case 'COMPRESSED_BOTTOM_QUARTILE':
      return 'Compressed Vol (Bottom 25%)';
    case 'NORMAL_MEDIAN':
      return 'Normal Vol (25–75th pct)';
    case 'ELEVATED_TOP_QUARTILE':
      return 'Elevated Vol (Top 25%)';
    case 'STRESS_TOP_DECILE':
      return 'Stress Vol (Top 10%)';
    case 'TAIL_CRISIS_TOP_5PCT':
      return 'Tail Crisis Vol (Top 5%)';
    default:
      return 'VIX Regime N/A';
  }
}

/**
 * Computes 5-trading-day VIX percentage velocity from trailing daily VIX candles.
 */
export function computeVix5dVelocityPct(
  vixCandles: Array<{ close: number }> | null | undefined,
): number | null {
  if (!Array.isArray(vixCandles) || vixCandles.length < 6) return null;
  const latest = vixCandles[vixCandles.length - 1]?.close;
  const fiveBack = vixCandles[vixCandles.length - 6]?.close;
  if (
    typeof latest !== 'number' ||
    !Number.isFinite(latest) ||
    latest <= 0 ||
    typeof fiveBack !== 'number' ||
    !Number.isFinite(fiveBack) ||
    fiveBack <= 0
  ) {
    return null;
  }
  return Number((((latest - fiveBack) / fiveBack) * 100).toFixed(1));
}
