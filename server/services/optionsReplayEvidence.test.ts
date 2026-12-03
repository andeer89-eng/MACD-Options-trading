import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOptionsReplayEvidence } from './optionsReplayEvidence.ts';

const SYMBOL = 'AAPL261218C00200000';
const ENTRY_MS = Date.parse('2026-11-20T15:00:00.000Z');
const LATER_MS = Date.parse('2026-11-20T15:10:00.000Z');

function contract(overrides: Record<string, unknown> = {}) {
  return {
    occSymbol: SYMBOL,
    underlyingSymbol: 'AAPL',
    optionType: 'CALL',
    expirationDate: '2026-12-18',
    strikePrice: 200,
    dte: 28,
    moneynessPct: 0,
    feed: 'opra',
    calibrationEligible: true,
    bidPrice: 2,
    askPrice: 2.1,
    bidSize: 25,
    askSize: 25,
    spreadPercent: 4.88,
    quoteTimestamp: '2026-11-20T15:00:00.000Z',
    quoteAgeMs: 1_500,
    quoteStatus: 'FRESH',
    impliedVolatility: 0.3,
    delta: 0.5,
    gamma: 0.01,
    theta: -0.05,
    vega: 0.1,
    openInterest: 100,
    closePrice: 2.05,
    tradable: true,
    contractMetadataTimestamp: '2026-11-20T15:00:00.000Z',
    underlyingPrice: 205,
    underlyingSource: 'iex',
    underlyingTimestamp: '2026-11-20T15:00:00.000Z',
    ...overrides,
  };
}

function record(capturedAt: string, contractOverrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: '1.0.0',
    recordId: `rec-${capturedAt}`,
    nyDate: capturedAt.slice(0, 10),
    sessionSlot: 'OPEN',
    capturedAt,
    feed: 'opra',
    requestedUnderlyings: ['AAPL'],
    dteRange: { min: 7, max: 60 },
    moneynessBandPct: 10,
    calibrationEligible: true,
    calibrationExclusionReasons: [],
    dataQualityStatus: 'OK',
    snapshotCount: 1,
    batchCount: 1,
    contracts: [contract(contractOverrides)],
    errors: [],
    duplicateOfDigest: null,
    canonicalSha256: 'a'.repeat(64),
  } as any;
}

function replay(params: { records: any[]; entryAtMs: number; exitAtMs: number }) {
  return buildOptionsReplayEvidence({
    records: params.records,
    request: {
      occSymbol: SYMBOL,
      entrySide: 'BUY',
      contracts: 1,
      entryAtMs: params.entryAtMs,
      exitAtMs: params.exitAtMs,
    },
  });
}

test('replay evidence selects the latest capture at or before each leg, never a later one', () => {
  const result = replay({
    records: [
      record('2026-11-20T15:00:00.000Z', { bidPrice: 2, askPrice: 2.1 }),
      record('2026-11-20T15:10:00.000Z', { bidPrice: 5, askPrice: 5.1 }),
    ],
    entryAtMs: Date.parse('2026-11-20T15:05:00.000Z'),
    exitAtMs: LATER_MS,
  });

  assert.equal(result.status, 'FILLED');
  assert.equal(result.failureReason, null);
  assert.equal(result.entryEvidence?.capturedAt, '2026-11-20T15:00:00.000Z');
  assert.equal(result.replay?.entryFillPrice, 2.11);
  assert.equal(result.exitEvidence?.capturedAt, '2026-11-20T15:10:00.000Z');
  assert.equal(result.replay?.exitFillPrice, 4.99);
});

test('engine refusals surface as failureReason while keeping quote evidence', () => {
  const result = replay({
    records: [
      record('2026-11-20T15:00:00.000Z', { feed: 'indicative' }),
      record('2026-11-20T15:10:00.000Z', { bidPrice: 3, askPrice: 3.1 }),
    ],
    entryAtMs: ENTRY_MS,
    exitAtMs: LATER_MS,
  });

  assert.equal(result.status, 'INELIGIBLE');
  assert.equal(result.failureReason, 'FEED_NOT_OPRA');
  assert.ok(result.replay, 'engine result is kept so the refusal detail is inspectable');
  assert.equal(result.replay?.ineligibilityReason, 'FEED_NOT_OPRA');
  assert.equal(result.entryEvidence?.feed, 'indicative');
});

test('replay evidence distinguishes missing quotes from exhausted history', () => {
  const records = [record('2026-11-20T15:00:00.000Z')];

  const missingExit = replay({
    records,
    entryAtMs: ENTRY_MS,
    exitAtMs: Date.parse('2026-11-20T15:30:00.000Z'),
  });
  assert.equal(missingExit.failureReason, 'EXIT_QUOTE_UNAVAILABLE');
  assert.equal(missingExit.replay, null);

  const beforeHistory = replay({
    records,
    entryAtMs: Date.parse('2026-11-20T14:00:00.000Z'),
    exitAtMs: ENTRY_MS,
  });
  assert.equal(beforeHistory.failureReason, 'HISTORY_WINDOW_EXHAUSTED');
  assert.equal(beforeHistory.entryEvidence, null);
});
