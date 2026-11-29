import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyOptionLifecycleActivities } from './optionLifecycleReconciliation.ts';
import { buildOptionLifecycleSettlementPreview } from './optionLifecycleSettlementPreview.ts';
import { buildPositionReconciliation } from './positionReconciliation.ts';

test('early short-put assignment flows through settlement preview and equity-position reconciliation without posting accounting', () => {
  const lifecycleEvents = [
    {
      activityId: 'early-assignment-2026-11-20',
      activityType: 'OPASN',
      date: '2026-11-20',
      symbol: 'AAPL261218P00150000',
      qty: 1,
      netAmount: 0,
      price: null,
      status: 'executed',
      description: 'Early assignment',
    },
    {
      activityId: 'early-assignment-2026-11-20',
      activityType: 'OPTRD',
      date: '2026-11-20',
      symbol: 'AAPL',
      qty: 100,
      netAmount: -15_000,
      price: 150,
      status: 'executed',
      description: 'Underlying shares delivered',
    },
  ];

  const [group] = classifyOptionLifecycleActivities(lifecycleEvents);
  assert.ok(group);
  assert.equal(group.classification, 'ASSIGNMENT_WITH_UNDERLYING_TRADE');
  assert.equal(group.settlementEvidence.status, 'BROKER_LEGS_MATCHED');
  assert.equal(group.settlementEvidence.expectedUnderlyingShareDelta, 100);

  const preview = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [{
      id: 'short-put-open',
      symbol: 'AAPL261218P00150000',
      asset_class: 'us_option',
      side: 'sell',
      filled_qty: 1,
      filled_avg_price: 2.4,
      filled_at: '2026-11-19T15:00:00.000Z',
      submitted_at: '2026-11-19T15:00:00.000Z',
    }],
    fills: [],
    lifecycleHistoryComplete: true,
    orderHistoryComplete: true,
    fillHistoryComplete: true,
    brokerPositions: [{ symbol: 'AAPL', qty: 100, asset_class: 'us_equity' }],
    asOf: '2026-11-20T21:00:00.000Z',
  });

  assert.equal(preview.length, 1);
  assert.equal(preview[0].status, 'PREVIEW_READY');
  assert.equal(preview[0].date, '2026-11-20');
  assert.equal(preview[0].optionPositionSide, 'SHORT');
  assert.equal(preview[0].premiumAmount, 240);
  assert.equal(preview[0].effectiveUnderlyingPrice, 147.6);
  assert.equal(preview[0].combinedCashDeltaPreview, -14_760);
  assert.equal(preview[0].feesIncluded, false);
  assert.equal(preview[0].accountingApplied, false);

  const reconciliation = buildPositionReconciliation({
    brokerPositions: [{ symbol: 'AAPL', qty: 100, asset_class: 'us_equity' }],
    orders: [],
    optionLifecycle: {
      events: lifecycleEvents.map((event, index) => ({
        ...event,
        activityKey: `${event.activityId}|${event.activityType}|${event.symbol}`,
      })),
      sourceHistoryComplete: true,
      ledgerHistoryComplete: true,
      fetchedAt: '2026-11-20T21:00:00.000Z',
      asOf: '2026-11-20T21:05:00.000Z',
    },
  });

  const equityRow = reconciliation.rows.find((row) => row.symbol === 'AAPL');
  assert.ok(equityRow);
  assert.equal(equityRow.brokerQty, 100);
  assert.equal(equityRow.lifecycleNetQty, 100);
  assert.equal(equityRow.reconciledNetQty, 100);
  assert.equal(equityRow.unexplainedQty, 0);
  assert.equal(equityRow.classification, 'LIFECYCLE_NET_EQUALS_BROKER');
  assert.equal(equityRow.lifecycleCashDelta, -15_000);
  assert.equal(reconciliation.optionLifecycle.evidenceApplied, true);

  // This pipeline is evidence and preview only: no journal/cash/P&L posting.
  assert.equal(preview[0].accountingApplied, false);
  assert.equal(group.accountingApplied, false);
});
