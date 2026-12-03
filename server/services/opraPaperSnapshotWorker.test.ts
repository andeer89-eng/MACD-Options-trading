import test from 'node:test';
import assert from 'node:assert/strict';
import { createInMemoryOpraSnapshotStore, type OpraUniverseSessionRecord } from './opraSnapshotRecorder.ts';
import { createOpraPaperSnapshotWorker } from './opraPaperSnapshotWorker.ts';

function makeRecord(nyDate: string, sessionSlot: 'OPEN' | 'MIDDAY' | 'CLOSE', feed: 'opra' | 'indicative'): OpraUniverseSessionRecord {
  return {
    schemaVersion: '1.0.0',
    recordId: `${nyDate}_${sessionSlot}_fixture`,
    nyDate,
    sessionSlot,
    capturedAt: '2026-12-03T15:00:00.000Z',
    feed,
    requestedUnderlyings: ['SPY'],
    dteRange: { min: 3, max: 60 },
    moneynessBandPct: 0.25,
    calibrationEligible: feed === 'opra',
    calibrationExclusionReasons: feed === 'opra' ? [] : ['INDICATIVE_FEED_NOT_ELIGIBLE'],
    dataQualityStatus: feed === 'opra' ? 'OK' : 'INDICATIVE_ONLY',
    snapshotCount: 0,
    batchCount: 0,
    contracts: [],
    errors: [],
    duplicateOfDigest: null,
    canonicalSha256: 'a'.repeat(64),
  };
}

test('Paper OPRA worker captures once per New York session slot and skips an existing capture', async () => {
  const nowMs = Date.parse('2026-12-03T15:00:00.000Z'); // 10:00 EST, OPEN
  const store = createInMemoryOpraSnapshotStore();
  let calls = 0;
  const worker = createOpraPaperSnapshotWorker({
    isPaperConfigured: () => true,
    store,
    now: () => nowMs,
    recordSession: async ({ feed, sessionSlot }) => {
      calls += 1;
      const record = makeRecord('2026-12-03', sessionSlot, feed);
      await store.saveIfAbsent(record);
      return { saved: true, duplicate: false, record };
    },
  });

  const first = await worker.tick();
  assert.equal(first.status, 'RECORDED');
  if (first.status === 'RECORDED') {
    assert.equal(first.feed, 'opra');
    assert.equal(first.calibrationEligible, true);
  }
  const second = await worker.tick();
  assert.equal(second.status, 'ALREADY_CAPTURED');
  assert.equal(calls, 1);
});

test('Paper OPRA worker falls back to Indicative only on explicit OPRA entitlement failure', async () => {
  const store = createInMemoryOpraSnapshotStore();
  const calls: string[] = [];
  const worker = createOpraPaperSnapshotWorker({
    isPaperConfigured: () => true,
    store,
    now: () => Date.parse('2026-12-03T15:00:00.000Z'),
    recordSession: async ({ feed, sessionSlot }) => {
      calls.push(feed);
      if (feed === 'opra') throw new Error('Account not entitled to OPRA subscription');
      const record = makeRecord('2026-12-03', sessionSlot, feed);
      await store.saveIfAbsent(record);
      return { saved: true, duplicate: false, record };
    },
  });

  const result = await worker.tick();
  assert.deepEqual(calls, ['opra', 'indicative']);
  assert.equal(result.status, 'RECORDED');
  if (result.status === 'RECORDED') {
    assert.equal(result.feed, 'indicative');
    assert.equal(result.calibrationEligible, false);
  }
});

test('Paper OPRA worker does not fall back to Indicative for non-entitlement errors', async () => {
  const store = createInMemoryOpraSnapshotStore();
  const calls: string[] = [];
  const worker = createOpraPaperSnapshotWorker({
    isPaperConfigured: () => true,
    store,
    now: () => Date.parse('2026-12-03T15:00:00.000Z'),
    recordSession: async ({ feed }) => {
      calls.push(feed);
      throw new Error('Temporary upstream timeout');
    },
  });
  const result = await worker.tick();
  assert.equal(result.status, 'FAILED');
  assert.deepEqual(calls, ['opra']);
});

test('Paper OPRA worker is disabled without Paper configuration and does not collect outside market sessions', async () => {
  const store = createInMemoryOpraSnapshotStore();
  let calls = 0;
  const disabled = createOpraPaperSnapshotWorker({
    isPaperConfigured: () => false,
    store,
    now: () => Date.parse('2026-12-03T15:00:00.000Z'),
    recordSession: async () => { calls += 1; throw new Error('must not run'); },
  });
  assert.equal((await disabled.tick()).status, 'DISABLED');

  const outside = createOpraPaperSnapshotWorker({
    isPaperConfigured: () => true,
    store,
    now: () => Date.parse('2026-12-03T22:00:00.000Z'),
    recordSession: async () => { calls += 1; throw new Error('must not run'); },
  });
  assert.equal((await outside.tick()).status, 'OUTSIDE_SESSION');
  assert.equal(calls, 0);
});
