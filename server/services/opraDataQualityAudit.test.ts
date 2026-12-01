import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_OPRA_UNIVERSE_15,
  createInMemoryOpraSnapshotStore,
  createOpraForwardSnapshotRecorder,
} from './opraSnapshotRecorder.ts';
import { auditOpraSnapshotHistory } from './opraDataQualityAudit.ts';

function buildRecorder(feed: 'opra' | 'indicative', nowMs: number) {
  const store = createInMemoryOpraSnapshotStore();
  const recorder = createOpraForwardSnapshotRecorder({
    store,
    now: () => nowMs,
    getUnderlyingSpot: async (symbol) => ({
      symbol,
      price: 200,
      source: 'TEST_SPOT',
      timestamp: new Date(nowMs - 2000).toISOString(),
    }),
    getOptionContracts: async ({ underlying, type }) => [
      {
        id: `${underlying}-${type}-1`,
        symbol: `${underlying}260619${type === 'call' ? 'C' : 'P'}00200000`,
        name: `${underlying} 200 ${type}`,
        underlying_symbol: underlying,
        expiration_date: '2026-06-19',
        type,
        strike_price: 200,
        close_price: 4.5,
        open_interest: 1250,
        tradable: true,
      },
    ],
    getOptionSnapshots: async ({ symbols }) => ({
      feed,
      fetchedAt: new Date(nowMs).toISOString(),
      snapshots: symbols.map((symbol) => ({
        symbol,
        feed,
        bidPrice: 4.4,
        askPrice: 4.6,
        bidSize: 15,
        askSize: 18,
        quoteTimestamp: new Date(nowMs - 1500).toISOString(),
        quoteAgeMs: 1500,
        spreadPercent: 4.44,
        delta: symbol.includes('C') ? 0.52 : -0.48,
        gamma: 0.03,
        theta: -0.05,
        vega: 0.14,
        impliedVolatility: 0.28,
        tradePrice: 4.5,
        tradeSize: 5,
        tradeTimestamp: new Date(nowMs - 3000).toISOString(),
        quoteStatus: 'FRESH' as const,
        isUsable: true,
      })),
    }),
  });
  return { store, recorder };
}

test('auditOpraSnapshotHistory passes when OPRA sessions cover >=50% universe with verified SHA-256 and fresh quotes', async () => {
  const nowMs = Date.parse('2026-05-15T15:00:00.000Z');
  const { recorder, store } = buildRecorder('opra', nowMs);
  await recorder.recordSession({
    symbols: DEFAULT_OPRA_UNIVERSE_15.slice(0, 10),
    feed: 'opra',
  });

  const records = await store.listRecords(20);
  const report = auditOpraSnapshotHistory(records, { nowMs });

  assert.equal(report.auditStatus, 'PASS');
  assert.equal(report.calibrationReadyForOptionBacktest, true);
  assert.equal(report.totalSessions, 1);
  assert.equal(report.opraSessions, 1);
  assert.equal(report.indicativeSessions, 0);
  assert.equal(report.integrityVerifiedCount, 1);
  assert.deepEqual(report.tamperedRecordIds, []);
  assert.equal(report.opraContracts, 20);
  assert.equal(report.calibrationEligibleContracts, 20);
  assert.equal(report.freshQuotePct, 100);
  assert.equal(report.bidAskCompletenessPct, 100);
  assert.equal(report.greeksCompletenessPct, 100);
  assert.equal(report.universeCoverage.coveredCount, 10);
  assert.equal(report.universeCoverage.targetCount, 15);
  assert.equal(report.opraMedianSpreadPct, 4.44);
  assert.equal(report.indicativeMedianSpreadPct, null);
});

test('auditOpraSnapshotHistory enforces INDICATIVE_ONLY_DEV and blocks calibration on indicative feeds', async () => {
  const nowMs = Date.parse('2026-05-15T15:00:00.000Z');
  const { recorder, store } = buildRecorder('indicative', nowMs);
  await recorder.recordSession({
    symbols: ['AAPL', 'SPY'],
    feed: 'indicative',
  });

  const records = await store.listRecords(20);
  const report = auditOpraSnapshotHistory(records, { nowMs });

  assert.equal(report.auditStatus, 'INDICATIVE_ONLY_DEV');
  assert.equal(report.calibrationReadyForOptionBacktest, false);
  assert.equal(report.calibrationEligibleContracts, 0);
  assert.equal(report.indicativeContracts, 4);
  assert.equal(report.indicativeMedianSpreadPct, 4.44);
  assert.equal(report.opraMedianSpreadPct, null);
  assert.ok(report.blockers.includes('OPRA_FEED_NOT_ENTITLED_INDICATIVE_ONLY'));
});

test('auditOpraSnapshotHistory fails immediately if any snapshot SHA-256 integrity verification fails', async () => {
  const nowMs = Date.parse('2026-05-15T15:00:00.000Z');
  const { recorder, store } = buildRecorder('opra', nowMs);
  await recorder.recordSession({
    symbols: DEFAULT_OPRA_UNIVERSE_15.slice(0, 8),
    feed: 'opra',
  });

  const records = await store.listRecords(20);
  records[0].contracts[0].bidPrice = 999.99; // tamper payload after SHA-256 seal
  const report = auditOpraSnapshotHistory(records, { nowMs });

  assert.equal(report.auditStatus, 'FAIL');
  assert.equal(report.calibrationReadyForOptionBacktest, false);
  assert.deepEqual(report.tamperedRecordIds, [records[0].recordId]);
  assert.ok(report.blockers.some((b) => b.startsWith('INTEGRITY_FAILURE')));
});

test('auditOpraSnapshotHistory returns FAIL when no snapshot sessions have been recorded yet', () => {
  const report = auditOpraSnapshotHistory([]);
  assert.equal(report.auditStatus, 'FAIL');
  assert.equal(report.totalSessions, 0);
  assert.ok(report.blockers.includes('NO_SNAPSHOT_SESSIONS_RECORDED'));
});
