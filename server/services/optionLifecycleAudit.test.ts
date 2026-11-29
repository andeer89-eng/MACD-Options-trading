import test from 'node:test';
import assert from 'node:assert/strict';
import { digestShadowInput } from './shadowInputManifest.ts';
import { buildOptionLifecycleAudit, type OptionLifecycleAuditEventInput } from './optionLifecycleAudit.ts';

function makeEvent(
  overrides: Partial<OptionLifecycleAuditEventInput> = {},
): OptionLifecycleAuditEventInput {
  const base: OptionLifecycleAuditEventInput = {
    ownerId: 'owner-a',
    activityId: 'activity-1',
    activityKey: undefined,
    activityType: 'OPASN',
    activitySubType: undefined,
    date: '2026-11-28',
    symbol: 'SPY261218P00560000',
    qty: 1,
    netAmount: 0,
    price: null,
    status: 'executed',
    description: 'Option Assignment',
    source: 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
    schemaVersion: 1,
  };
  const event = { ...base, ...overrides };
  const schemaVersion = Number(event.schemaVersion || 1);
  const payload = schemaVersion === 1
    ? {
        schemaVersion: 1,
        activityId: event.activityId,
        activityType: event.activityType,
        date: event.date,
        symbol: event.symbol || '',
        qty: event.qty,
        netAmount: event.netAmount,
        price: event.price,
        status: event.status,
        description: event.description || '',
        source: event.source || 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
      }
    : {
        schemaVersion: 2,
        activityKey: event.activityKey || [event.activityId, event.activityType, event.symbol || ''].join('|'),
        activityId: event.activityId,
        activityType: event.activityType,
        activitySubType: event.activitySubType || '',
        date: event.date,
        symbol: event.symbol || '',
        qty: event.qty,
        netAmount: event.netAmount,
        price: event.price,
        status: event.status,
        description: event.description || '',
        source: event.source || 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
      };
  event.schemaVersion = schemaVersion;
  if (schemaVersion === 2) {
    event.activityKey = event.activityKey || [event.activityId, event.activityType, event.symbol || ''].join('|');
    event.activitySubType = event.activitySubType || '';
  }
  event.eventDigest = digestShadowInput(payload);
  return event;
}

function makeSync(events: OptionLifecycleAuditEventInput[], complete = true) {
  const eventDigests = events.map((event) => event.eventDigest!).sort();
  const payload = {
    schemaVersion: 1,
    syncId: 'sync-001',
    ownerId: 'owner-a',
    source: 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
    mode: 'PAPER',
    fetchedAt: '2026-11-28T12:00:00.000Z',
    historyComplete: complete,
    historyError: complete ? null : 'pagination cap reached',
    receivedCount: events.length,
    uniqueEventCount: events.length,
    eventDigest: digestShadowInput(eventDigests),
  };
  return { ...payload, syncDigest: digestShadowInput(payload) };
}

test('lifecycle audit verifies complete event coverage and classifies physical lifecycle without synthesizing shares', () => {
  const events = [
    makeEvent({ activityId: 'assign-1', activityType: 'OPASN', description: 'Option Assignment' }),
    makeEvent({ activityId: 'trade-1', activityType: 'OPTRD', description: 'Option Trade' }),
    makeEvent({ activityId: 'expiry-1', activityType: 'OPEXP', symbol: 'SPY261218P00550000' }),
    makeEvent({ activityId: 'exercise-1', activityType: 'OPEXC', symbol: 'AAPL261218C00200000', date: '2026-11-28' }),
    makeEvent({ activityId: 'ca-1', activityType: 'OPCA', symbol: 'SPY261218P00560000' }),
    makeEvent({ activityId: 'cash-1', activityType: 'OPCSH', symbol: 'SPY261218P00560000' }),
  ];
  const result = buildOptionLifecycleAudit({
    ownerId: 'owner-a',
    events,
    syncManifest: makeSync(events),
    currentBrokerHistoryComplete: true,
    brokerPositions: [
      { symbol: 'SPY', qty: 100, side: 'long', asset_class: 'us_equity' },
      { symbol: 'SPY261218P00560000', qty: -1, side: 'short', asset_class: 'us_option' },
    ],
    asOf: new Date('2026-11-28T13:00:00.000Z'),
  });
  assert.equal(result.coverage.integrityVerified, true);
  assert.equal(result.coverage.reconciliationComplete, true);
  assert.equal(result.summary.assignmentEvents, 1);
  assert.equal(result.summary.exerciseEvents, 1);
  assert.equal(result.summary.expirationEvents, 1);
  assert.equal(result.summary.optionTradeEvents, 1);
  assert.equal(result.summary.corporateActionEvents, 1);
  assert.equal(result.summary.cashSettlementEvents, 1);
  const assignment = result.events.find((event) => event.activityId === 'assign-1')!;
  assert.equal(assignment.occ?.underlying, 'SPY');
  assert.equal(assignment.occ?.optionType, 'PUT');
  assert.equal(assignment.currentUnderlyingPositionQty, 100);
  assert.equal(assignment.currentOptionPositionQty, -1);
  assert.equal(assignment.review, 'EQUITY_INVENTORY_REVIEW_REQUIRED');
  assert.equal(assignment.notes.some((note) => note.includes('no share quantity is synthesized') || note.includes('does not synthesize')), true);
  const opca = result.events.find((event) => event.activityId === 'ca-1')!;
  assert.equal(opca.review, 'CONTRACT_ADJUSTMENT_REVIEW_REQUIRED');
  const cash = result.events.find((event) => event.activityId === 'cash-1')!;
  assert.equal(cash.review, 'CASH_SETTLEMENT_REVIEW_REQUIRED');
});

test('lifecycle audit marks missing symbols for manual review but retains the immutable event', () => {
  const events = [makeEvent({ activityId: 'missing-symbol', symbol: '' })];
  const result = buildOptionLifecycleAudit({
    ownerId: 'owner-a',
    events,
    syncManifest: makeSync(events),
    brokerPositions: [],
    asOf: new Date('2026-11-28T13:00:00.000Z'),
  });
  assert.equal(result.coverage.integrityVerified, true);
  assert.equal(result.summary.missingOccSymbols, 1);
  assert.equal(result.events[0].review, 'MISSING_OCC_SYMBOL');
  assert.equal(result.events[0].symbol, null);
});

test('incomplete, stale, truncated or digest-mismatched activity history cannot be reported as reconciled', () => {
  const events = [makeEvent()];
  const stale = buildOptionLifecycleAudit({
    ownerId: 'owner-a',
    events,
    syncManifest: makeSync(events),
    brokerPositions: [],
    asOf: new Date('2026-11-30T13:00:00.000Z'),
  });
  assert.equal(stale.coverage.syncStale, true);
  assert.equal(stale.coverage.reconciliationComplete, false);

  const incomplete = buildOptionLifecycleAudit({
    ownerId: 'owner-a',
    events,
    syncManifest: makeSync(events, false),
    brokerPositions: [],
    asOf: new Date('2026-11-28T13:00:00.000Z'),
  });
  assert.equal(incomplete.coverage.historyComplete, false);
  assert.equal(incomplete.coverage.integrityVerified, true);
  assert.equal(incomplete.coverage.reconciliationComplete, false);

  const truncated = buildOptionLifecycleAudit({
    ownerId: 'owner-a',
    events,
    syncManifest: makeSync(events),
    brokerPositions: [],
    historyTruncated: true,
    asOf: new Date('2026-11-28T13:00:00.000Z'),
  });
  assert.equal(truncated.coverage.integrityVerified, false);

  const tampered = buildOptionLifecycleAudit({
    ownerId: 'owner-a',
    events: [{ ...events[0], qty: 9 }],
    syncManifest: makeSync(events),
    brokerPositions: [],
    asOf: new Date('2026-11-28T13:00:00.000Z'),
  });
  assert.equal(tampered.coverage.eventIntegrityVerified, false);
  assert.equal(tampered.coverage.integrityVerified, false);
});

test('lifecycle audit refuses a sync manifest belonging to a different owner', () => {
  const events = [makeEvent()];
  const manifest = { ...makeSync(events), ownerId: 'owner-b' };
  const payload = {
    schemaVersion: 1,
    syncId: manifest.syncId,
    ownerId: manifest.ownerId,
    source: manifest.source,
    mode: manifest.mode,
    fetchedAt: manifest.fetchedAt,
    historyComplete: manifest.historyComplete,
    historyError: manifest.historyError,
    receivedCount: manifest.receivedCount,
    uniqueEventCount: manifest.uniqueEventCount,
    eventDigest: manifest.eventDigest,
  };
  manifest.syncDigest = digestShadowInput(payload);
  const result = buildOptionLifecycleAudit({
    ownerId: 'owner-a',
    events,
    syncManifest: manifest,
    brokerPositions: [],
    asOf: new Date('2026-11-28T13:00:00.000Z'),
  });
  assert.equal(result.coverage.syncManifestIntegrityVerified, false);
  assert.equal(result.coverage.reconciliationComplete, false);
});


test('schema-v2 audit accepts paired broker rows that reuse activityId and verifies composite activity keys', () => {
  const events = [
    makeEvent({
      activityId: 'shared-activity-1',
      activityKey: 'shared-activity-1|OPASN|SPY261218P00560000',
      activityType: 'OPASN',
      schemaVersion: 2,
      symbol: 'SPY261218P00560000',
      qty: 1,
    }),
    makeEvent({
      activityId: 'shared-activity-1',
      activityKey: 'shared-activity-1|OPTRD|SPY',
      activityType: 'OPTRD',
      schemaVersion: 2,
      symbol: 'SPY',
      qty: -100,
      netAmount: 56_000,
      price: 560,
    }),
  ];
  const result = buildOptionLifecycleAudit({
    ownerId: 'owner-a',
    events,
    syncManifest: makeSync(events),
    currentBrokerHistoryComplete: true,
    brokerPositions: [{ symbol: 'SPY', qty: 100, side: 'long', asset_class: 'us_equity' }],
    asOf: new Date('2026-11-28T13:00:00.000Z'),
  });
  assert.equal(result.coverage.eventIntegrityVerified, true);
  assert.equal(result.coverage.eventCountMatchesSync, true);
  assert.equal(result.coverage.eventDigestMatchesSync, true);
  assert.equal(result.coverage.integrityVerified, true);
  assert.equal(result.coverage.reconciliationComplete, true);
  assert.equal(result.summary.assignmentEvents, 1);
  assert.equal(result.summary.optionTradeEvents, 1);
  assert.deepEqual(result.events[0].relatedSameDayLifecycleEventIds, ['shared-activity-1|OPTRD|SPY']);
});

test('schema-v2 audit detects an immutable payload mismatch on a paired activity row', () => {
  const events = [
    makeEvent({
      activityId: 'shared-activity-2',
      activityKey: 'shared-activity-2|OPASN|SPY261218P00560000',
      activityType: 'OPASN',
      schemaVersion: 2,
      symbol: 'SPY261218P00560000',
      qty: 1,
    }),
    makeEvent({
      activityId: 'shared-activity-2',
      activityKey: 'shared-activity-2|OPTRD|SPY',
      activityType: 'OPTRD',
      schemaVersion: 2,
      symbol: 'SPY',
      qty: -100,
      netAmount: 56_000,
      price: 560,
    }),
  ];
  events[1].qty = -99;
  const result = buildOptionLifecycleAudit({
    ownerId: 'owner-a',
    events,
    syncManifest: makeSync(events),
    brokerPositions: [],
    asOf: new Date('2026-11-28T13:00:00.000Z'),
  });
  assert.equal(result.coverage.eventIntegrityVerified, false);
  assert.equal(result.coverage.integrityVerified, false);
  assert.equal(result.coverage.reconciliationComplete, false);
});
