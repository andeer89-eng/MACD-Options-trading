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

test('pairs short call assignment with executed underlying sale and keeps accounting pending', () => {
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
  assert.equal(group.requiresFollowUp, true);
  assert.equal(group.accountingApplied, false);
  assert.equal(group.settlementEvidence.status, 'BROKER_LEGS_MATCHED');
  assert.equal(group.settlementEvidence.optionType, 'CALL');
  assert.equal(group.settlementEvidence.optionPositionSide, 'SHORT');
  assert.equal(group.settlementEvidence.underlyingAction, 'SELL');
  assert.equal(group.settlementEvidence.expectedUnderlyingShareDelta, -200);
  assert.equal(group.settlementEvidence.expectedUnderlyingCashDelta, 30_000);
  assert.equal(group.settlementEvidence.cashDeltaMatches, true);
  assert.equal(group.settlementEvidence.premiumTransferStatus, 'NOT_COMPUTED_FIFO_OPTION_LOT_REQUIRED');
});

test('pairs short put assignment with executed underlying purchase', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ symbol: 'AAPL261218P00150000', qty: 1 }),
    event({
      activityType: 'OPTRD',
      symbol: 'AAPL',
      qty: 100,
      netAmount: -15_000,
      price: 150,
    }),
  ]);
  assert.equal(group.classification, 'ASSIGNMENT_WITH_UNDERLYING_TRADE');
  assert.equal(group.settlementEvidence.optionType, 'PUT');
  assert.equal(group.settlementEvidence.underlyingAction, 'BUY');
  assert.equal(group.settlementEvidence.expectedUnderlyingShareDelta, 100);
  assert.equal(group.settlementEvidence.status, 'BROKER_LEGS_MATCHED');
});

test('pairs long call exercise with executed underlying purchase', () => {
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
  assert.equal(group.requiresFollowUp, true);
  assert.equal(group.settlementEvidence.status, 'BROKER_LEGS_MATCHED');
  assert.equal(group.settlementEvidence.optionPositionSide, 'LONG');
  assert.equal(group.settlementEvidence.underlyingAction, 'BUY');
});

test('pairs long put exercise with executed underlying sale', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ activityType: 'OPEXC', symbol: 'AAPL261218P00150000', qty: -1 }),
    event({
      activityType: 'OPTRD',
      symbol: 'AAPL',
      qty: -100,
      netAmount: 15_000,
      price: 150,
    }),
  ]);
  assert.equal(group.settlementEvidence.optionType, 'PUT');
  assert.equal(group.settlementEvidence.underlyingAction, 'SELL');
  assert.equal(group.settlementEvidence.expectedUnderlyingShareDelta, -100);
  assert.equal(group.settlementEvidence.status, 'BROKER_LEGS_MATCHED');
});

test('marks assignment without its paired OPTRD as pending follow-up', () => {
  const [group] = classifyOptionLifecycleActivities([event({ qty: 1 })]);
  assert.equal(group.classification, 'PENDING_UNDERLYING_TRADE');
  assert.equal(group.requiresFollowUp, true);
  assert.equal(group.underlyingShareDelta, 0);
  assert.equal(group.settlementEvidence.status, 'REVIEW_REQUIRED');
  assert.ok(group.settlementEvidence.reasons.includes('PAIRED_OPTRD_MISSING'));
});

test('flags a wrong underlying, share direction, strike price, or cash delta for review', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ qty: 1 }),
    event({
      activityType: 'OPTRD',
      symbol: 'MSFT',
      qty: 100,
      netAmount: -14_900,
      price: 149,
    }),
  ]);
  assert.equal(group.settlementEvidence.status, 'REVIEW_REQUIRED');
  assert.ok(group.settlementEvidence.reasons.includes('UNDERLYING_SYMBOL_MISMATCH'));
  assert.ok(group.settlementEvidence.reasons.includes('UNDERLYING_SHARE_DELTA_MISMATCH'));
  assert.ok(group.settlementEvidence.reasons.includes('UNDERLYING_PRICE_DOES_NOT_MATCH_STRIKE'));
});

test('flags non-standard or adjusted share quantities rather than normalizing to 100x', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ qty: 1 }),
    event({
      activityType: 'OPTRD',
      symbol: 'AAPL',
      qty: -150,
      netAmount: 22_500,
      price: 150,
    }),
  ]);
  assert.equal(group.standardMultiplierCheck, 'DIFFERENT_OR_NONSTANDARD');
  assert.equal(group.settlementEvidence.status, 'REVIEW_REQUIRED');
  assert.ok(group.settlementEvidence.reasons.includes('UNDERLYING_SHARE_DELTA_MISMATCH'));
  assert.equal(group.settlementEvidence.reportedUnderlyingShareDelta, -150);
});

test('classifies OTM expiry without treating it as a delivery and keeps its lot in follow-up', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ activityType: 'OPEXP', qty: -1 }),
  ]);
  assert.equal(group.classification, 'EXPIRED_WITHOUT_DELIVERY');
  assert.equal(group.requiresFollowUp, true);
  assert.equal(group.underlyingShareDelta, 0);
  assert.equal(group.settlementEvidence.status, 'NOT_APPLICABLE');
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
  assert.equal(group.requiresFollowUp, true);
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
  assert.equal(group.requiresFollowUp, true);
});

test('flags an underlying trade without its option lifecycle sibling', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({ activityType: 'OPTRD', symbol: 'AAPL', qty: 100, netAmount: -15_000, price: 150 }),
  ]);
  assert.equal(group.classification, 'UNDERLYING_TRADE_ONLY');
  assert.equal(group.requiresFollowUp, true);
});


test('classifies index exercise plus OPCSH as cash settlement without inventing OPTRD', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({
      activityId: 'spx-cash-exercise',
      activityType: 'OPEXC',
      symbol: 'SPXW261120C06000000',
      qty: -1,
      date: '2026-11-20',
    }),
    event({
      activityId: 'spx-cash-exercise',
      activityType: 'OPCSH',
      symbol: '',
      qty: 0,
      netAmount: 5_000,
      date: '2026-11-21',
      description: 'Index option cash settlement',
    }),
  ]);
  assert.equal(group.classification, 'CASH_SETTLEMENT');
  assert.equal(group.optionEvents.length, 1);
  assert.equal(group.cashSettlements.length, 1);
  assert.equal(group.underlyingTrades.length, 0);
  assert.equal(group.cashDelta, 5_000);
  assert.equal(group.requiresFollowUp, true);
  assert.equal(group.accountingApplied, false);
});

test('classifies index assignment plus OPCSH as cash settlement ahead of pending share delivery', () => {
  const [group] = classifyOptionLifecycleActivities([
    event({
      activityId: 'spx-cash-assignment',
      activityType: 'OPASN',
      symbol: 'SPXW261120P06000000',
      qty: 1,
      date: '2026-11-20',
    }),
    event({
      activityId: 'spx-cash-assignment',
      activityType: 'OPCSH',
      symbol: '',
      qty: 0,
      netAmount: -5_000,
      date: '2026-11-21',
      description: 'Index option cash settlement',
    }),
  ]);
  assert.equal(group.classification, 'CASH_SETTLEMENT');
  assert.equal(group.cashSettlements.length, 1);
  assert.equal(group.underlyingTrades.length, 0);
});
