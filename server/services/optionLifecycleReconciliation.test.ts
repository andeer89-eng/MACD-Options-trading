import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyOptionLifecycleActivities } from './optionLifecycleReconciliation.ts';

const event = (overrides: Record<string, unknown>) => ({
  activityId: 'group-1',
  activityType: 'OPASN',
  date: '2026-11-20',
  symbol: 'AAPL261218C00150000',
  qty: 2,
  netAmount: 0,
  price: null,
  status: 'executed',
  description: '',
  ...overrides,
});

test('pairs assignment and underlying OPTRD rows sharing one broker activity ID', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ qty: 2 }),
    event({
      activityType: 'OPTRD',
      symbol: 'AAPL',
      qty: -200,
      netAmount: 30_000,
      price: 150,
      description: 'Underlying shares sold on assignment',
    }),
  ]);
  assert.equal(group.classification, 'ASSIGNMENT_WITH_UNDERLYING_TRADE');
  assert.equal(group.underlyingShareDelta, -200);
  assert.equal(group.cashDelta, 30_000);
  assert.equal(group.standardMultiplierCheck, 'MATCH');
  assert.equal(group.requiresFollowUp, false);
  assert.equal(group.accountingApplied, false);
});

test('pairs exercise and underlying purchase rows without synthesizing a fill', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ activityType: 'OPEXC', qty: -2 }),
    event({
      activityType: 'OPTRD',
      symbol: 'AAPL',
      qty: 200,
      netAmount: -30_000,
      price: 150,
    }),
  ]);
  assert.equal(group.classification, 'EXERCISE_WITH_UNDERLYING_TRADE');
  assert.equal(group.underlyingShareDelta, 200);
  assert.equal(group.cashDelta, -30_000);
  assert.equal(group.standardMultiplierCheck, 'MATCH');
  assert.equal(group.accountingApplied, false);
});

test('marks assignment without its paired OPTRD as pending follow-up', () => {
  const [group] = classifyOptionLifecycleActivities([event({ qty: 1 })]);
  assert.equal(group.classification, 'PENDING_UNDERLYING_TRADE');
  assert.equal(group.requiresFollowUp, true);
  assert.equal(group.underlyingShareDelta, 0);
});

test('classifies OTM expiry without treating it as a delivery', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ activityType: 'OPEXP', qty: -1 }),
  ]);
  assert.equal(group.classification, 'EXPIRED_WITHOUT_DELIVERY');
  assert.equal(group.requiresFollowUp, false);
  assert.equal(group.underlyingShareDelta, 0);
});

test('pairs OPCA remove/add siblings with the same ID and subtype', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({
      activityType: 'OPCA',
      activitySubType: 'SPLIT.FSPLIT',
      symbol: 'AAPL261218C00150000',
      qty: -1,
      netAmount: 10,
    }),
    event({
      activityType: 'OPCA',
      activitySubType: 'SPLIT.FSPLIT',
      symbol: 'AAPL261218C00149000',
      qty: 1,
      netAmount: -10,
    }),
  ]);
  assert.equal(group.classification, 'CORPORATE_ACTION_REPLACEMENT');
  assert.equal(group.corporateActions.length, 2);
  assert.equal(group.cashDelta, 0);
  assert.equal(group.accountingApplied, false);
});

test('retains OPCSH cash settlement even when no symbol is supplied', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({
      activityType: 'OPCSH',
      symbol: '',
      qty: 0,
      netAmount: -115.88,
      description: 'Option cash deliverable',
    }),
  ]);
  assert.equal(group.classification, 'CASH_SETTLEMENT');
  assert.equal(group.cashDelta, -115.88);
  assert.equal(group.underlyingShareDelta, 0);
});

test('flags an underlying trade without its option lifecycle sibling', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ activityType: 'OPTRD', symbol: 'AAPL', qty: 100, netAmount: -15_000 }),
  ]);
  assert.equal(group.classification, 'UNDERLYING_TRADE_ONLY');
  assert.equal(group.requiresFollowUp, true);
});
