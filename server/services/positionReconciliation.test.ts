import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildPositionReconciliation } from './positionReconciliation.ts';

const completeLifecycle = (events: any[], overrides: Record<string, unknown> = {}) => ({
  events,
  sourceHistoryComplete: true,
  ledgerHistoryComplete: true,
  fetchedAt: '2026-11-29T12:00:00.000Z',
  asOf: '2026-11-29T12:05:00.000Z',
  ...overrides,
});

const lifecycleEvent = (overrides: Record<string, unknown> = {}) => ({
  activityId: 'activity-assignment-1',
  activityKey: 'activity-assignment-1|OPASN|AAPL261218P00150000',
  activityType: 'OPASN',
  date: '2026-11-29',
  symbol: 'AAPL261218P00150000',
  qty: 2,
  netAmount: 0,
  status: 'executed',
  ...overrides,
});

describe('position reconciliation provenance', () => {
  it('matches ledger net fills to the current broker quantity without treating it as proof of complete provenance', () => {
    const result = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'AAPL', qty: '3', side: 'long', asset_class: 'us_equity' }],
      orders: [{ clientOrderId: 'app-order-1', events: [
        { eventType: 'FILL_RECORDED', symbol: 'AAPL', payload: { side: 'buy', qty: 5 } },
        { eventType: 'FILL_RECORDED', symbol: 'AAPL', payload: { side: 'sell', qty: 2 } },
      ] }],
    });
    assert.equal(result.rows[0].brokerQty, 3);
    assert.equal(result.rows[0].ledgerNetFillQty, 3);
    assert.equal(result.rows[0].reconciledNetQty, 3);
    assert.equal(result.rows[0].classification, 'LEDGER_NET_EQUALS_BROKER');
    assert.match(result.interpretation, /not a cash-balance reconciliation/);
  });

  it('classifies holdings with no app fill provenance as unattributed, not as a confirmed mismatch', () => {
    const result = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'MSFT', qty: '7', side: 'long', asset_class: 'us_equity' }],
      orders: [],
    });
    assert.equal(result.rows[0].classification, 'UNATTRIBUTED_OR_EXTERNAL_ACTIVITY');
    assert.equal(result.rows[0].unexplainedQty, 7);
    assert.equal(result.summary.unattributedOrExternalActivity, 1);
  });

  it('exposes unexplained variance when ledger and broker quantities differ', () => {
    const result = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'NVDA', qty: '2', side: 'long' }],
      orders: [{ clientOrderId: 'app-order-2', events: [
        { eventType: 'FILL_RECORDED', symbol: 'NVDA', payload: { side: 'buy', qty: 5 } },
      ] }],
    });
    assert.equal(result.rows[0].unexplainedQty, -3);
    assert.equal(result.rows[0].classification, 'UNEXPLAINED_VARIANCE');
  });

  it('normalizes short positions and short-sale fills to negative quantities', () => {
    const result = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'TSLA', qty: '4', side: 'short' }],
      orders: [{ clientOrderId: 'app-order-3', events: [
        { eventType: 'FILL_RECORDED', symbol: 'TSLA', payload: { side: 'sell_short', qty: 4 } },
      ] }],
    });
    assert.equal(result.rows[0].brokerQty, -4);
    assert.equal(result.rows[0].ledgerNetFillQty, -4);
    assert.equal(result.rows[0].reconciledNetQty, -4);
    assert.equal(result.rows[0].classification, 'LEDGER_NET_EQUALS_BROKER');
  });

  it('adds broker-reported OPTRD share movement to position reconciliation for a paired assignment', () => {
    const result = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'AAPL', qty: -200, side: 'short', asset_class: 'us_equity' }],
      orders: [],
      optionLifecycle: completeLifecycle([
        lifecycleEvent(),
        lifecycleEvent({
          activityKey: 'activity-assignment-1|OPTRD|AAPL',
          activityType: 'OPTRD',
          symbol: 'AAPL',
          qty: -200,
          netAmount: 30_000,
        }),
      ]),
    });
    assert.equal(result.rows[0].lifecycleNetQty, -200);
    assert.equal(result.rows[0].reconciledNetQty, -200);
    assert.equal(result.rows[0].unexplainedQty, 0);
    assert.equal(result.rows[0].classification, 'LIFECYCLE_NET_EQUALS_BROKER');
    assert.equal(result.optionLifecycle.underlyingTradeCount, 1);
    assert.equal(result.optionLifecycle.underlyingShareDelta, -200);
    assert.equal(result.optionLifecycle.underlyingTradeCashDelta, 30_000);
    assert.equal(result.optionLifecycle.evidenceApplied, true);
  });

  it('deduplicates a lifecycle OPTRD already represented by a regular FILL_RECORDED activity', () => {
    const result = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'AAPL', qty: 100, side: 'long', asset_class: 'us_equity' }],
      orders: [{ clientOrderId: 'manual-stock-order', events: [
        { eventType: 'FILL_RECORDED', symbol: 'AAPL', payload: { activityId: 'activity-assignment-1', side: 'buy', qty: 100 } },
      ] }],
      optionLifecycle: completeLifecycle([
        lifecycleEvent({ qty: 1 }),
        lifecycleEvent({
          activityKey: 'activity-assignment-1|OPTRD|AAPL',
          activityType: 'OPTRD',
          symbol: 'AAPL',
          qty: 100,
          netAmount: -15_000,
        }),
      ]),
    });
    assert.equal(result.rows[0].ledgerNetFillQty, 100);
    assert.equal(result.rows[0].lifecycleNetQty, 0);
    assert.equal(result.rows[0].reconciledNetQty, 100);
    assert.equal(result.rows[0].classification, 'LEDGER_NET_EQUALS_BROKER');
    assert.equal(result.optionLifecycle.duplicateFillActivitiesSkipped, 1);
    assert.equal(result.optionLifecycle.activityCount, 2);
  });

  it('uses the actual share quantity and flags a nonstandard deliverable instead of assuming 100x', () => {
    const result = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'AAPL', qty: 150, side: 'long', asset_class: 'us_equity' }],
      orders: [],
      optionLifecycle: completeLifecycle([
        lifecycleEvent({ qty: -2 }),
        lifecycleEvent({
          activityKey: 'activity-assignment-1|OPTRD|AAPL',
          activityType: 'OPTRD',
          symbol: 'AAPL',
          qty: 150,
          netAmount: -22_500,
        }),
      ]),
    });
    assert.equal(result.rows[0].lifecycleNetQty, 150);
    assert.equal(result.optionLifecycle.nonStandardDeliverableCount, 1);
    assert.equal(result.rows[0].classification, 'LIFECYCLE_NET_EQUALS_BROKER');
  });

  it('does not use incomplete or stale lifecycle histories to explain broker positions', () => {
    const events = [
      lifecycleEvent(),
      lifecycleEvent({
        activityKey: 'activity-assignment-1|OPTRD|AAPL',
        activityType: 'OPTRD',
        symbol: 'AAPL',
        qty: 100,
        netAmount: -15_000,
      }),
    ];
    const incomplete = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'AAPL', qty: 100, side: 'long' }],
      orders: [],
      optionLifecycle: completeLifecycle(events, { sourceHistoryComplete: false }),
    });
    assert.equal(incomplete.rows[0].classification, 'UNATTRIBUTED_OR_EXTERNAL_ACTIVITY');
    assert.equal(incomplete.optionLifecycle.evidenceApplied, false);
    assert.equal(incomplete.optionLifecycle.evidenceReason, 'OPTION_LIFECYCLE_HISTORY_INCOMPLETE');

    const stale = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'AAPL', qty: 100, side: 'long' }],
      orders: [],
      optionLifecycle: completeLifecycle(events, {
        fetchedAt: '2026-11-27T00:00:00.000Z',
      }),
    });
    assert.equal(stale.rows[0].classification, 'UNATTRIBUTED_OR_EXTERNAL_ACTIVITY');
    assert.equal(stale.optionLifecycle.evidenceApplied, false);
    assert.equal(stale.optionLifecycle.evidenceReason, 'OPTION_LIFECYCLE_SYNC_STALE_OR_AFTER_POSITION_SNAPSHOT');
  });

  it('fails closed for malformed broker quantities, fills, and lifecycle OPTRD records', () => {
    assert.throws(() => buildPositionReconciliation({
      brokerPositions: [{ symbol: 'AAPL', qty: 'not-a-number' }],
      orders: [],
    }), /invalid quantity/);
    assert.throws(() => buildPositionReconciliation({
      brokerPositions: [],
      orders: [{ clientOrderId: 'bad', events: [
        { eventType: 'FILL_RECORDED', symbol: 'AAPL', payload: { side: 'buy', qty: -1 } },
      ] }],
    }), /invalid fill/);
    assert.throws(() => buildPositionReconciliation({
      brokerPositions: [],
      orders: [],
      optionLifecycle: completeLifecycle([
        lifecycleEvent({ status: 'pending' }),
        lifecycleEvent({
          activityKey: 'activity-assignment-1|OPTRD|AAPL',
          activityType: 'OPTRD',
          symbol: 'AAPL',
          qty: 100,
          netAmount: -15_000,
          status: 'pending',
        }),
      ]),
    }), /not a valid executed underlying-share movement/);
    assert.throws(() => buildPositionReconciliation({
      brokerPositions: [],
      orders: [],
      optionLifecycle: completeLifecycle([
        lifecycleEvent(),
        lifecycleEvent({
          activityKey: 'activity-assignment-1|OPTRD|AAPL',
          activityType: 'OPTRD',
          symbol: 'AAPL',
          qty: 100,
          netAmount: -15_000,
        }),
        lifecycleEvent({
          activityKey: 'activity-assignment-1|OPTRD|AAPL',
          activityType: 'OPTRD',
          symbol: 'AAPL',
          qty: 200,
          netAmount: -30_000,
        }),
      ]),
    }), /conflicting records/);
  });
});
