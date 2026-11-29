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


test('early call/put exercise and assignment reconcile delivered equity shares with FIFO premium previews', () => {
  const scenarios = [
    {
      name: 'early-long-call-exercise',
      activityType: 'OPEXC',
      optionSymbol: 'AAPL261218C00200000',
      optionQty: -1,
      optionSide: 'buy',
      openingPremium: 5,
      strike: 200,
      underlyingQty: 100,
      underlyingCashDelta: -20_000,
      expectedSide: 'LONG',
      expectedPremiumAmount: 500,
      expectedPremiumCashDelta: -500,
      expectedEffectivePrice: 205,
      expectedCombinedCashDelta: -20_500,
    },
    {
      name: 'early-short-call-assignment',
      activityType: 'OPASN',
      optionSymbol: 'AAPL261218C00200000',
      optionQty: 1,
      optionSide: 'sell',
      openingPremium: 4,
      strike: 200,
      underlyingQty: -100,
      underlyingCashDelta: 20_000,
      expectedSide: 'SHORT',
      expectedPremiumAmount: 400,
      expectedPremiumCashDelta: 400,
      expectedEffectivePrice: 204,
      expectedCombinedCashDelta: 20_400,
    },
    {
      name: 'early-long-put-exercise',
      activityType: 'OPEXC',
      optionSymbol: 'AAPL261218P00150000',
      optionQty: -1,
      optionSide: 'buy',
      openingPremium: 5,
      strike: 150,
      underlyingQty: -100,
      underlyingCashDelta: 15_000,
      expectedSide: 'LONG',
      expectedPremiumAmount: 500,
      expectedPremiumCashDelta: -500,
      expectedEffectivePrice: 145,
      expectedCombinedCashDelta: 14_500,
    },
  ] as const;

  for (const scenario of scenarios) {
    const activityId = scenario.name;
    const lifecycleEvents = [
      {
        activityId,
        activityType: scenario.activityType,
        date: '2026-11-20',
        symbol: scenario.optionSymbol,
        qty: scenario.optionQty,
        netAmount: 0,
        price: null,
        status: 'executed',
        description: 'Early option exercise or assignment',
      },
      {
        activityId,
        activityType: 'OPTRD',
        date: '2026-11-20',
        symbol: 'AAPL',
        qty: scenario.underlyingQty,
        netAmount: scenario.underlyingCashDelta,
        price: scenario.strike,
        status: 'executed',
        description: 'Underlying shares delivered at OCC strike',
      },
    ];
    const [group] = classifyOptionLifecycleActivities(lifecycleEvents);
    assert.ok(group, scenario.name);
    assert.equal(group.classification,
      scenario.activityType === 'OPASN' ? 'ASSIGNMENT_WITH_UNDERLYING_TRADE' : 'EXERCISE_WITH_UNDERLYING_TRADE');
    assert.equal(group.settlementEvidence.status, 'BROKER_LEGS_MATCHED');
    assert.equal(group.settlementEvidence.expectedUnderlyingShareDelta, scenario.underlyingQty);
    assert.equal(group.accountingApplied, false);

    const preview = buildOptionLifecycleSettlementPreview({
      groups: [group],
      orders: [{
        id: `${scenario.name}-open`,
        symbol: scenario.optionSymbol,
        asset_class: 'us_option',
        side: scenario.optionSide,
        filled_qty: 1,
        filled_avg_price: scenario.openingPremium,
        filled_at: '2026-11-19T15:00:00.000Z',
        submitted_at: '2026-11-19T15:00:00.000Z',
      }],
      fills: [],
      lifecycleHistoryComplete: true,
      orderHistoryComplete: true,
      fillHistoryComplete: true,
      brokerPositions: [{ symbol: 'AAPL', qty: scenario.underlyingQty, asset_class: 'us_equity' }],
      asOf: '2026-11-20T21:00:00.000Z',
    });

    assert.equal(preview.length, 1, scenario.name);
    assert.equal(preview[0].status, 'PREVIEW_READY', scenario.name);
    assert.equal(preview[0].optionPositionSide, scenario.expectedSide, scenario.name);
    assert.equal(preview[0].premiumAmount, scenario.expectedPremiumAmount, scenario.name);
    assert.equal(preview[0].premiumCashDelta, scenario.expectedPremiumCashDelta, scenario.name);
    assert.equal(preview[0].effectiveUnderlyingPrice, scenario.expectedEffectivePrice, scenario.name);
    assert.equal(preview[0].combinedCashDeltaPreview, scenario.expectedCombinedCashDelta, scenario.name);
    assert.equal(preview[0].feesIncluded, false, scenario.name);
    assert.equal(preview[0].accountingApplied, false, scenario.name);

    const reconciliation = buildPositionReconciliation({
      brokerPositions: [{ symbol: 'AAPL', qty: scenario.underlyingQty, asset_class: 'us_equity' }],
      orders: [],
      optionLifecycle: {
        events: lifecycleEvents.map((event) => ({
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
    assert.ok(equityRow, scenario.name);
    assert.equal(equityRow.brokerQty, scenario.underlyingQty, scenario.name);
    assert.equal(equityRow.lifecycleNetQty, scenario.underlyingQty, scenario.name);
    assert.equal(equityRow.reconciledNetQty, scenario.underlyingQty, scenario.name);
    assert.equal(equityRow.unexplainedQty, 0, scenario.name);
    assert.equal(equityRow.classification, 'LIFECYCLE_NET_EQUALS_BROKER', scenario.name);
    assert.equal(equityRow.lifecycleCashDelta, scenario.underlyingCashDelta, scenario.name);
    assert.equal(reconciliation.optionLifecycle.evidenceApplied, true, scenario.name);
  }
});
