import test from 'node:test';
import assert from 'node:assert/strict';
import { digestShadowInput } from './shadowInputManifest.ts';
import {
  buildOptionLifecycleAudit,
  type OptionLifecycleAuditEventInput,
  type OptionLifecycleSyncManifestInput,
} from './optionLifecycleAudit.ts';

const OWNER = 'paper-owner-1';
const FETCHED_AT = '2026-11-29T12:00:00.000Z';
const AS_OF = '2026-11-29T12:05:00.000Z';

function eventV2(overrides: Partial<OptionLifecycleAuditEventInput> & {
  activityId: string;
  activityType: string;
  symbol?: string | null;
}): OptionLifecycleAuditEventInput {
  const activityId = overrides.activityId;
  const activityType = overrides.activityType;
  const symbol = String(overrides.symbol || '').trim().toUpperCase();
  const activityKey = overrides.activityKey || [activityId, activityType, symbol].join('|');
  const payload = {
    schemaVersion: 2,
    activityKey,
    activityId,
    activityType,
    activitySubType: String(overrides.activitySubType || '').trim().toUpperCase(),
    date: overrides.date || '2026-11-20',
    symbol,
    qty: overrides.qty ?? 1,
    netAmount: overrides.netAmount ?? 0,
    price: overrides.price ?? null,
    status: overrides.status || 'executed',
    description: overrides.description || '',
    source: 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
  };
  return {
    ...payload,
    ownerId: OWNER,
    eventDigest: digestShadowInput(payload),
  };
}

function eventV1(overrides: Partial<OptionLifecycleAuditEventInput> & {
  activityId: string;
  activityType: string;
  symbol?: string | null;
}): OptionLifecycleAuditEventInput {
  const payload = {
    schemaVersion: 1,
    activityId: overrides.activityId,
    activityType: overrides.activityType,
    date: overrides.date || '2026-11-20',
    symbol: String(overrides.symbol || '').trim().toUpperCase(),
    qty: overrides.qty ?? 1,
    netAmount: overrides.netAmount ?? 0,
    price: overrides.price ?? null,
    status: overrides.status || 'executed',
    description: overrides.description || '',
    source: 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
  };
  return {
    ...payload,
    ownerId: OWNER,
    eventDigest: digestShadowInput(payload),
  };
}

function createSyncManifest(
  events: OptionLifecycleAuditEventInput[],
  overrides: Partial<OptionLifecycleSyncManifestInput> = {},
): OptionLifecycleSyncManifestInput {
  const eventDigests = events.map(event => String(event.eventDigest)).sort();
  const payload = {
    schemaVersion: 1,
    syncId: 'sync-001',
    ownerId: OWNER,
    source: 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
    mode: 'PAPER',
    fetchedAt: FETCHED_AT,
    historyComplete: true,
    historyError: null,
    receivedCount: events.length,
    uniqueEventCount: events.length,
    eventDigest: digestShadowInput(eventDigests),
    ...overrides,
  };
  return {
    ...payload,
    syncDigest: digestShadowInput(payload),
  };
}

function createLifecycleEvents(): OptionLifecycleAuditEventInput[] {
  return [
    eventV2({
      activityId: 'assignment-1',
      activityType: 'OPASN',
      symbol: 'SPY261120P00560000',
      qty: 1,
      date: '2026-11-20',
      description: 'Option Assignment',
    }),
    eventV2({
      activityId: 'assignment-1',
      activityType: 'OPTRD',
      symbol: 'SPY',
      qty: -100,
      netAmount: 56_000,
      price: 560,
      date: '2026-11-20',
      description: 'Underlying shares sold on assignment',
    }),
    eventV2({
      activityId: 'exercise-1',
      activityType: 'OPEXC',
      symbol: 'AAPL261121C00200000',
      qty: -1,
      date: '2026-11-21',
      description: 'Option Exercise',
    }),
    eventV2({
      activityId: 'exercise-1',
      activityType: 'OPTRD',
      symbol: 'AAPL',
      qty: 100,
      netAmount: -20_000,
      price: 200,
      date: '2026-11-21',
      description: 'Underlying shares purchased on exercise',
    }),
    eventV2({
      activityId: 'expiry-1',
      activityType: 'OPEXP',
      symbol: 'SPY261121P00550000',
      qty: -1,
      date: '2026-11-21',
      description: 'Option Expiration',
    }),
    eventV2({
      activityId: 'corporate-action-1',
      activityType: 'OPCA',
      activitySubType: 'SPLIT.FSPLIT',
      symbol: 'AAPL261218C00200000',
      qty: -1,
      date: '2026-11-22',
      description: 'Remove old contract',
    }),
    eventV2({
      activityId: 'corporate-action-1',
      activityType: 'OPCA',
      activitySubType: 'SPLIT.FSPLIT',
      symbol: 'AAPL261218C00199000',
      qty: 1,
      date: '2026-11-22',
      description: 'Add adjusted contract',
    }),
    eventV2({
      activityId: 'cash-1',
      activityType: 'OPCSH',
      symbol: '',
      qty: 0,
      netAmount: -115.88,
      date: '2026-11-22',
      description: 'Options Cash',
    }),
  ];
}

test('audit verifies immutable schema-v2 siblings sharing broker activity IDs', () => {
  const events = createLifecycleEvents();
  const audit = buildOptionLifecycleAudit({
    ownerId: OWNER,
    events,
    syncManifest: createSyncManifest(events),
    brokerPositions: [
      { symbol: 'SPY', qty: 100, side: 'short' },
      { symbol: 'AAPL', qty: 100, side: 'long' },
    ],
    asOf: new Date(AS_OF),
    currentBrokerHistoryComplete: true,
  });

  assert.equal(audit.coverage.syncManifestPresent, true);
  assert.equal(audit.coverage.historyComplete, true);
  assert.equal(audit.coverage.syncManifestIntegrityVerified, true);
  assert.equal(audit.coverage.eventIntegrityVerified, true);
  assert.equal(audit.coverage.eventDigestMatchesSync, true);
  assert.equal(audit.coverage.eventCountMatchesSync, true);
  assert.equal(audit.coverage.integrityVerified, true);
  assert.equal(audit.coverage.reconciliationComplete, true);
  assert.equal(audit.summary.totalEvents, 8);
  assert.equal(audit.summary.assignmentEvents, 1);
  assert.equal(audit.summary.exerciseEvents, 1);
  assert.equal(audit.summary.expirationEvents, 1);
  assert.equal(audit.summary.optionTradeEvents, 2);
  assert.equal(audit.summary.corporateActionEvents, 2);
  assert.equal(audit.summary.cashSettlementEvents, 1);
  assert.equal(audit.events.filter(event => event.activityId === 'assignment-1').length, 2);
  assert.equal(audit.events.find(event => event.activityId === 'assignment-1' && event.activityType === 'OPASN')?.currentUnderlyingPositionQty, -100);
  assert.equal(audit.events.find(event => event.activityId === 'exercise-1' && event.activityType === 'OPEXC')?.currentUnderlyingPositionQty, 100);
  assert.equal(audit.events.find(event => event.activityType === 'OPCSH')?.review, 'MISSING_OCC_SYMBOL');
});

test('audit continues to verify legacy schema-v1 lifecycle records', () => {
  const events = [
    eventV1({
      activityId: 'legacy-assignment',
      activityType: 'OPASN',
      symbol: 'SPY261120P00560000',
    }),
  ];
  const audit = buildOptionLifecycleAudit({
    ownerId: OWNER,
    events,
    syncManifest: createSyncManifest(events),
    brokerPositions: [{ symbol: 'SPY', qty: 100, side: 'short' }],
    asOf: new Date(AS_OF),
    currentBrokerHistoryComplete: true,
  });
  assert.equal(audit.coverage.eventIntegrityVerified, true);
  assert.equal(audit.coverage.integrityVerified, true);
  assert.equal(audit.coverage.reconciliationComplete, true);
  assert.equal(audit.summary.assignmentEvents, 1);
});

test('audit fails closed for altered, duplicated, or digest-mismatched event rows', () => {
  const events = createLifecycleEvents();
  const tampered = events.map(event => ({ ...event }));
  tampered[1].netAmount = 1;
  const tamperedAudit = buildOptionLifecycleAudit({
    ownerId: OWNER,
    events: tampered,
    syncManifest: createSyncManifest(events),
    brokerPositions: [],
    asOf: new Date(AS_OF),
    currentBrokerHistoryComplete: true,
  });
  assert.equal(tamperedAudit.coverage.eventIntegrityVerified, false);
  assert.equal(tamperedAudit.coverage.integrityVerified, false);
  assert.equal(tamperedAudit.coverage.reconciliationComplete, false);

  const duplicated = [...events, { ...events[0] }];
  const duplicateAudit = buildOptionLifecycleAudit({
    ownerId: OWNER,
    events: duplicated,
    syncManifest: createSyncManifest(duplicated),
    brokerPositions: [],
    asOf: new Date(AS_OF),
    currentBrokerHistoryComplete: true,
  });
  assert.equal(duplicateAudit.coverage.eventIntegrityVerified, false);
  assert.equal(duplicateAudit.coverage.integrityVerified, false);
});

test('audit will not mark incomplete, stale, future-dated, or truncated histories reconciled', () => {
  const events = createLifecycleEvents();
  const manifest = createSyncManifest(events);
  const incompleteManifest = createSyncManifest(events, {
    historyComplete: false,
    historyError: 'Provider pagination failed',
  });
  const incomplete = buildOptionLifecycleAudit({
    ownerId: OWNER,
    events,
    syncManifest: incompleteManifest,
    brokerPositions: [],
    asOf: new Date(AS_OF),
    currentBrokerHistoryComplete: false,
    currentBrokerHistoryError: 'Provider pagination failed',
  });
  assert.equal(incomplete.coverage.integrityVerified, true);
  assert.equal(incomplete.coverage.reconciliationComplete, false);

  const stale = buildOptionLifecycleAudit({
    ownerId: OWNER,
    events,
    syncManifest: { ...manifest, fetchedAt: '2026-11-26T00:00:00.000Z' },
    brokerPositions: [],
    asOf: new Date(AS_OF),
    currentBrokerHistoryComplete: true,
  });
  assert.equal(stale.coverage.syncStale, true);
  assert.equal(stale.coverage.reconciliationComplete, false);

  const future = buildOptionLifecycleAudit({
    ownerId: OWNER,
    events,
    syncManifest: { ...manifest, fetchedAt: '2026-11-30T00:00:00.000Z' },
    brokerPositions: [],
    asOf: new Date(AS_OF),
    currentBrokerHistoryComplete: true,
  });
  assert.equal(future.coverage.syncStale, true);
  assert.equal(future.coverage.reconciliationComplete, false);

  const truncated = buildOptionLifecycleAudit({
    ownerId: OWNER,
    events,
    syncManifest: manifest,
    brokerPositions: [],
    asOf: new Date(AS_OF),
    historyTruncated: true,
    currentBrokerHistoryComplete: true,
  });
  assert.equal(truncated.coverage.historyTruncated, true);
  assert.equal(truncated.coverage.integrityVerified, false);
  assert.equal(truncated.coverage.reconciliationComplete, false);
});

test('audit rejects a sync manifest belonging to another owner and never applies accounting', () => {
  const events = createLifecycleEvents();
  const otherOwnerPayload = {
    ...createSyncManifest(events),
    ownerId: 'different-owner',
  };
  const manifestPayload = {
    schemaVersion: 1,
    syncId: otherOwnerPayload.syncId,
    ownerId: otherOwnerPayload.ownerId,
    source: otherOwnerPayload.source,
    mode: otherOwnerPayload.mode,
    fetchedAt: otherOwnerPayload.fetchedAt,
    historyComplete: otherOwnerPayload.historyComplete,
    historyError: otherOwnerPayload.historyError || null,
    receivedCount: otherOwnerPayload.receivedCount,
    uniqueEventCount: otherOwnerPayload.uniqueEventCount,
    eventDigest: otherOwnerPayload.eventDigest,
  };
  const wrongOwnerManifest = {
    ...otherOwnerPayload,
    syncDigest: digestShadowInput(manifestPayload),
  };
  const audit = buildOptionLifecycleAudit({
    ownerId: OWNER,
    events,
    syncManifest: wrongOwnerManifest,
    brokerPositions: [],
    asOf: new Date(AS_OF),
    currentBrokerHistoryComplete: true,
  });
  assert.equal(audit.coverage.syncManifestIntegrityVerified, false);
  assert.equal(audit.coverage.integrityVerified, false);
  assert.equal(audit.coverage.reconciliationComplete, false);
  assert.ok(audit.limitations.some(note => note.includes('not a share/cash ledger')));
});
