import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOpraIvHistoryReport } from './opraIvHistory.ts';
import type { OpraUniverseSessionRecord } from './opraSnapshotRecorder.ts';

function record(day: number, iv: number, options: { feed?: 'opra' | 'indicative'; quality?: 'OK' | 'PARTIAL'; extraCapture?: boolean } = {}): OpraUniverseSessionRecord {
  const date = new Date(Date.UTC(2026, 0, 1 + day));
  const nyDate = date.toISOString().slice(0, 10);
  const capturedAt = new Date(date.getTime() + 20 * 60 * 60 * 1000 + (options.extraCapture ? 60 * 60 * 1000 : 0)).toISOString();
  const feed = options.feed ?? 'opra';
  const contract = {
    occSymbol: 'AAPL260220C00200000',
    underlyingSymbol: 'AAPL',
    optionType: 'CALL' as const,
    expirationDate: '2026-02-20',
    strikePrice: 200,
    dte: 30,
    moneynessPct: 0.02,
    feed,
    calibrationEligible: true,
    bidPrice: 2,
    askPrice: 2.1,
    bidSize: 10,
    askSize: 10,
    spreadPercent: 4.8,
    quoteTimestamp: capturedAt,
    quoteAgeMs: 1000,
    quoteStatus: 'FRESH' as const,
    impliedVolatility: iv,
    delta: 0.35,
    gamma: 0.02,
    theta: -0.04,
    vega: 0.15,
    openInterest: 1000,
    closePrice: 2.05,
    tradable: true,
    contractMetadataTimestamp: capturedAt,
    underlyingPrice: 200,
    underlyingSource: 'ALPACA_IEX_LATEST_TRADE',
    underlyingTimestamp: capturedAt,
  };
  const base: OpraUniverseSessionRecord = {
    schemaVersion: '1.0.0',
    recordId: `opra-${day}${options.extraCapture ? '-later' : ''}`,
    nyDate,
    sessionSlot: 'CLOSE',
    capturedAt,
    feed,
    requestedUnderlyings: ['AAPL'],
    dteRange: { min: 7, max: 60 },
    moneynessBandPct: 0.25,
    calibrationEligible: true,
    calibrationExclusionReasons: [],
    dataQualityStatus: options.quality ?? 'OK',
    snapshotCount: 1,
    batchCount: 1,
    contracts: [contract],
    errors: [],
    duplicateOfDigest: null,
    canonicalSha256: 'a'.repeat(64),
  };
  return base;
}

const query = {
  underlying: 'AAPL',
  optionType: 'CALL' as const,
  dteBucket: '31-60' as const,
  deltaBucket: '25-40' as const,
  asOfMs: Date.parse('2026-02-15T23:59:00.000Z'),
  lookbackCalendarDays: 365,
  minimumObservations: 20,
};

test('OPRA IV history computes daily median, IV rank and percentile from eligible session observations', () => {
  const records = Array.from({ length: 25 }, (_, day) => record(day, 0.2 + day * 0.01));
  records.push(record(24, 0.6, { extraCapture: true }));
  const report = buildOpraIvHistoryReport({ ...query, records });
  assert.equal(report.status, 'PARTIAL_HISTORY');
  assert.equal(report.observationCount, 25, 'multiple captures on one session date must not overweight the date');
  assert.equal(report.currentIv, 0.6);
  assert.equal(report.minIv, 0.2);
  assert.equal(report.maxIv, 0.6);
  assert.equal(report.ivRankPct, 100);
  assert.equal(report.ivPercentilePct, 100);
  assert.equal(report.executionEligible, false);
  assert.match(report.canonicalSha256, /^[a-f0-9]{64}$/);
});

test('OPRA IV history excludes indicative, partial, stale and mismatched contracts', () => {
  const records = Array.from({ length: 25 }, (_, day) => record(day, 0.2 + day * 0.01));
  records.push(record(25, 0.9, { feed: 'indicative' }));
  records.push(record(26, 0.9, { quality: 'PARTIAL' }));
  const report = buildOpraIvHistoryReport({ ...query, records });
  assert.equal(report.observationCount, 25);
  assert.equal(report.currentIv, 0.44);
  assert.equal(report.sourceRecordCount, 25);
});

test('OPRA IV history returns unavailable rather than inventing rank with insufficient or flat history', () => {
  const short = buildOpraIvHistoryReport({
    ...query,
    records: Array.from({ length: 8 }, (_, day) => record(day, 0.25)),
  });
  assert.equal(short.status, 'INSUFFICIENT_HISTORY');
  assert.equal(short.ivRankPct, null);
  assert.equal(short.ivPercentilePct, null);
});
