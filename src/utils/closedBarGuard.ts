import type { Candle } from './trullasStrategy.ts';

/**
 * How long after its opening timestamp a bar can still receive ticks.
 *
 * Intraday intervals are exact. Daily/weekly/monthly bars arrive stamped either
 * at the session open or, for 24h instruments (crypto, some indices), at 00:00
 * UTC. Session-stamped bars are measured against the regular US cash session
 * length (6.5h); UTC-day bars are measured against their full calendar length,
 * so a crypto daily bar is not considered closed at the US close.
 */
const DAY_MS = 86_400_000;

export const BAR_SETTLEMENT_MS: Readonly<Record<string, number>> = Object.freeze({
  '1m': 60_000,
  '2m': 120_000,
  '5m': 300_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '60m': 3_600_000,
  '1h': 3_600_000,
  '90m': 5_400_000,
  '1d': 6.5 * 3_600_000, // regular US session, open to close
  '5d': 6.5 * 3_600_000,
  '1wk': 5 * DAY_MS, // five sessions, Monday open to Friday close
  '1mo': 21 * DAY_MS, // twenty-one sessions
});

/**
 * Calendar length of the timeframes that can be stamped at 00:00 UTC.
 * A bar is attributable to a full UTC day only when it starts on a UTC-midnight
 * boundary, which is how Yahoo stamps crypto and 24h index series.
 */
const UTC_DAY_SETTLEMENT_MS: Readonly<Record<string, number>> = Object.freeze({
  '1d': DAY_MS,
  '5d': 5 * DAY_MS,
  '1wk': 7 * DAY_MS, // a crypto week closes at the next Monday 00:00 UTC
  '1mo': 31 * DAY_MS, // a crypto month closes at the next month start; 31d never keeps a forming bar
});

/** True when the bar opens exactly at 00:00:00.000 UTC (crypto / 24h instruments). */
export function isUtcDayBar(timestampMs: number): boolean {
  return Number.isFinite(timestampMs) && timestampMs % DAY_MS === 0;
}

/** A bar is settled once enough time has elapsed since its opening timestamp. */
export function isBarSettled(candle: Candle, timeframe: string, nowMs: number): boolean {
  const settlementMs = BAR_SETTLEMENT_MS[timeframe];
  if (!settlementMs || !Number.isFinite(candle?.timestamp) || !Number.isFinite(nowMs)) {
    return true;
  }
  const elapsed = nowMs - candle.timestamp;
  if (elapsed <= 0) return false;
  const utcDaySettlementMs = UTC_DAY_SETTLEMENT_MS[timeframe];
  if (utcDaySettlementMs && isUtcDayBar(candle.timestamp) && elapsed < utcDaySettlementMs) {
    return false;
  }
  return elapsed >= settlementMs;
}

/**
 * Removes the trailing bars that are still forming.
 *
 * Simulations treat every bar as complete: an in-progress bar contributes a
 * partial high/low/close, so the same request returns different trades depending
 * on the wall-clock time it was made and can never be reproduced from the same
 * data later. Trimming is done from the tail until a settled bar is reached,
 * because a shortened or delayed feed can leave more than one open tail bar.
 * Live signal consumers that need the current tick keep using the raw series.
 */
export function dropFormingBar(
  candles: Candle[],
  timeframe: string,
  nowMs: number = Date.now(),
): Candle[] {
  if (!Array.isArray(candles) || candles.length === 0) return candles ?? [];
  let end = candles.length;
  while (end > 0 && !isBarSettled(candles[end - 1], timeframe, nowMs)) end--;
  return end === candles.length ? candles : candles.slice(0, end);
}

/**
 * Infers whether a candle series has daily-or-slower spacing (>= 18h median interval)
 * so intraday series (1m..4h) are never mistaken for unclosed 1d bars.
 */
export function isDailyCandleSeries(candles: Candle[]): boolean {
  if (!Array.isArray(candles) || candles.length < 4) return false;
  const diffs: number[] = [];
  const start = Math.max(1, candles.length - 10);
  for (let i = start; i < candles.length; i++) {
    const prevTs = candles[i - 1]?.timestamp;
    const curTs = candles[i]?.timestamp;
    if (Number.isFinite(prevTs) && Number.isFinite(curTs) && curTs > prevTs) {
      diffs.push(curTs - prevTs);
    }
  }
  if (diffs.length === 0) return false;
  diffs.sort((a, b) => a - b);
  const medianDelta = diffs[Math.floor(diffs.length / 2)];
  return medianDelta >= 18 * 3_600_000;
}

/**
 * For daily (`1d`) candle feeds during an open market session, trims the trailing
 * forming bar so structural indicators and volume-normalized scans don't whipsaw
 * on partial-day volume or unclosed tick noise. Intraday feeds and historical
 * settled bars are returned untouched.
 */
export function getSettledDailyCandles(
  candles: Candle[],
  timeframe?: string,
  nowMs: number = Date.now(),
  minRequiredBars: number = 20,
): { candles: Candle[]; droppedFormingBar: boolean } {
  if (!Array.isArray(candles) || candles.length === 0) {
    return { candles: candles ?? [], droppedFormingBar: false };
  }
  const treatAsDaily = timeframe ? timeframe === '1d' : isDailyCandleSeries(candles);
  if (!treatAsDaily) {
    return { candles, droppedFormingBar: false };
  }
  const settled = dropFormingBar(candles, '1d', nowMs);
  if (settled.length < candles.length && settled.length >= minRequiredBars) {
    return { candles: settled, droppedFormingBar: true };
  }
  return { candles, droppedFormingBar: false };
}
