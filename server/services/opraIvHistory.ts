import { createHash } from 'node:crypto';
import type { OpraUniverseSessionRecord } from './opraSnapshotRecorder.ts';

export type OpraIvDteBucket = '7-30' | '31-60' | '61-90' | '91-180' | '181-365';
export type OpraIvDeltaBucket = '10-25' | '25-40' | '40-60' | '60-75' | '75-100';

export interface OpraIvDailyObservation {
  nyDate: string;
  capturedAt: string;
  medianIv: number;
  contractCount: number;
  recordId: string;
}

export interface OpraIvHistoryReport {
  schemaVersion: '1.0.0';
  underlying: string;
  optionType: 'CALL' | 'PUT';
  dteBucket: OpraIvDteBucket;
  deltaBucket: OpraIvDeltaBucket;
  feed: 'opra';
  status: 'INSUFFICIENT_HISTORY' | 'PARTIAL_HISTORY' | 'ONE_YEAR_COVERAGE';
  lookbackCalendarDays: number;
  observationCount: number;
  requiredObservations: number;
  coverageStart: string | null;
  coverageEnd: string | null;
  currentIv: number | null;
  minIv: number | null;
  maxIv: number | null;
  ivRankPct: number | null;
  ivPercentilePct: number | null;
  observations: OpraIvDailyObservation[];
  sourceRecordCount: number;
  canonicalSha256: string;
  executionEligible: false;
  unavailableReason?: string;
}

const DTE_BUCKETS: Record<OpraIvDteBucket, [number, number]> = {
  '7-30': [7, 30],
  '31-60': [31, 60],
  '61-90': [61, 90],
  '91-180': [91, 180],
  '181-365': [181, 365],
};

const DELTA_BUCKETS: Record<OpraIvDeltaBucket, [number, number]> = {
  '10-25': [0.1, 0.25],
  '25-40': [0.25, 0.4],
  '40-60': [0.4, 0.6],
  '60-75': [0.6, 0.75],
  '75-100': [0.75, 1.0],
};

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * Builds a consistent daily IV time series from immutable OPRA snapshots.
 * Uses one latest capture per New York session date so multiple intraday
 * captures do not overweight a date. Indicative or ineligible records never
 * contribute to historical IV Rank/Percentile.
 */
export function buildOpraIvHistoryReport(params: {
  records: OpraUniverseSessionRecord[];
  underlying: string;
  optionType: 'CALL' | 'PUT';
  dteBucket: OpraIvDteBucket;
  deltaBucket: OpraIvDeltaBucket;
  asOfMs?: number;
  lookbackCalendarDays?: number;
  minimumObservations?: number;
}): OpraIvHistoryReport {
  const underlying = params.underlying.trim().toUpperCase();
  const now = params.asOfMs ?? Date.now();
  const lookbackCalendarDays = Math.max(30, Math.min(730, Math.floor(params.lookbackCalendarDays ?? 365)));
  const minimumObservations = Math.max(10, Math.min(252, Math.floor(params.minimumObservations ?? 20)));
  const cutoffDate = new Date(now - lookbackCalendarDays * 86_400_000).toISOString().slice(0, 10);
  const [minDte, maxDte] = DTE_BUCKETS[params.dteBucket];
  const [minDelta, maxDelta] = DELTA_BUCKETS[params.deltaBucket];

  const latestByDate = new Map<string, OpraIvDailyObservation>();
  const eligibleRecords = (Array.isArray(params.records) ? params.records : [])
    .filter(record =>
      record?.feed === 'opra' &&
      record.calibrationEligible === true &&
      record.dataQualityStatus === 'OK' &&
      record.nyDate >= cutoffDate &&
      Date.parse(record.capturedAt) <= now,
    )
    .sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));

  for (const record of eligibleRecords) {
    const ivs = record.contracts
      .filter(contract => {
        if (!contract.calibrationEligible || contract.feed !== 'opra') return false;
        if (contract.underlyingSymbol !== underlying || contract.optionType !== params.optionType) return false;
        if (!Number.isFinite(contract.dte) || contract.dte < minDte || contract.dte > maxDte) return false;
        if (contract.delta === null || !Number.isFinite(contract.delta)) return false;
        const absDelta = Math.abs(contract.delta);
        if (absDelta < minDelta || absDelta > maxDelta) return false;
        if (contract.quoteStatus !== 'FRESH' || contract.quoteAgeMs === null || contract.quoteAgeMs > 90_000) return false;
        const iv = contract.impliedVolatility;
        return iv !== null && Number.isFinite(iv) && iv > 0 && iv <= 5;
      })
      .map(contract => Number(contract.impliedVolatility))
      .filter(Number.isFinite);
    const dailyMedian = median(ivs);
    if (dailyMedian === null) continue;
    latestByDate.set(record.nyDate, {
      nyDate: record.nyDate,
      capturedAt: record.capturedAt,
      medianIv: Number(dailyMedian.toFixed(6)),
      contractCount: ivs.length,
      recordId: record.recordId,
    });
  }

  const observations = [...latestByDate.values()].sort((a, b) => a.nyDate.localeCompare(b.nyDate));
  const values = observations.map(item => item.medianIv);
  const minIv = values.length ? Math.min(...values) : null;
  const maxIv = values.length ? Math.max(...values) : null;
  const currentIv = values.length ? values[values.length - 1] : null;
  const hasRange = minIv !== null && maxIv !== null && maxIv > minIv;
  const ivRankPct = values.length >= minimumObservations && hasRange
    ? Number((((currentIv! - minIv!) / (maxIv! - minIv!)) * 100).toFixed(2))
    : null;
  const ivPercentilePct = values.length >= minimumObservations && currentIv !== null
    ? Number(((values.filter(value => value <= currentIv).length / values.length) * 100).toFixed(2))
    : null;
  const coverageDays = observations.length >= 2
    ? (Date.parse(`${observations[observations.length - 1].nyDate}T00:00:00Z`) -
       Date.parse(`${observations[0].nyDate}T00:00:00Z`)) / 86_400_000
    : 0;
  const status: OpraIvHistoryReport['status'] = observations.length < minimumObservations || !hasRange
    ? 'INSUFFICIENT_HISTORY'
    : observations.length >= 200 && coverageDays >= 300
      ? 'ONE_YEAR_COVERAGE'
      : 'PARTIAL_HISTORY';

  const payload = {
    schemaVersion: '1.0.0' as const,
    underlying,
    optionType: params.optionType,
    dteBucket: params.dteBucket,
    deltaBucket: params.deltaBucket,
    feed: 'opra' as const,
    status,
    lookbackCalendarDays,
    observationCount: observations.length,
    requiredObservations: minimumObservations,
    coverageStart: observations[0]?.nyDate ?? null,
    coverageEnd: observations[observations.length - 1]?.nyDate ?? null,
    currentIv,
    minIv,
    maxIv,
    ivRankPct,
    ivPercentilePct,
    observations,
    sourceRecordCount: eligibleRecords.length,
    executionEligible: false as const,
  };
  return {
    ...payload,
    canonicalSha256: digest(payload),
    ...(status === 'INSUFFICIENT_HISTORY'
      ? { unavailableReason: !hasRange
          ? 'At least two distinct IV levels and the minimum observation count are required.'
          : `Need at least ${minimumObservations} eligible OPRA session observations; received ${observations.length}.` }
      : {}),
  };
}
