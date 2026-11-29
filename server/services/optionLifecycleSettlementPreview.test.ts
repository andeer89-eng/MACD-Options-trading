import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyOptionLifecycleActivities } from './optionLifecycleReconciliation.ts';
import {
  buildOptionLifecycleSettlementPreview,
  type OptionSettlementPreviewOrder,
} from './optionLifecycleSettlementPreview.ts';

function lifecycleGroup(input: {
  id?: string;
  type: 'OPASN' | 'OPEXC';
  symbol: string;
  qty: number;
  date?: string;
  underlyingSymbol?: string;
  underlyingQty: number;
  strike: number;
  cashDelta: number;
}) {
  return classifyOptionLifecycleActivities([
    {
      activityId: input.id || 'delivery-1',
      activityType: input.type,
      date: input.date || '2026-11-20',
      symbol: input.symbol,
      qty: input.qty,
      netAmount: 0,
      price: null,
      status: 'executed',
      description: '',
    },
    {
      activityId: input.id || 'delivery-1',
      activityType: 'OPTRD',
      date: input.date || '2026-11-20',
      symbol: input.underlyingSymbol || 'AAPL',
      qty: input.underlyingQty,
      netAmount: input.cashDelta,
      price: input.strike,
      status: 'executed',
      description: '',
    },
  ])[0];
}

function optionOrder(input: {
  id: string;
  symbol?: string;
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  at: string;
}): OptionSettlementPreviewOrder {
  return {
    id: input.id,
    symbol: input.symbol || 'AAPL261218P00150000',
    asset_class: 'us_option',
    side: input.side,
    filled_qty: input.qty,
    filled_avg_price: input.price,
    filled_at: input.at,
    submitted_at: input.at,
  };
}

const completeHistory = {
  lifecycleHistoryComplete: true,
  orderHistoryComplete: true,
  fillHistoryComplete: true,
};

test('previews short put assignment premium as a reduction to share acquisition basis', () => {
  const group = lifecycleGroup({
    type: 'OPASN',
    symbol: 'AAPL261218P00150000',
    qty: 1,
    underlyingQty: 100,
    strike: 150,
    cashDelta: -15_000,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({
      id: 'short-put-open',
      side: 'sell',
      qty: 1,
      price: 2.4,
      at: '2026-11-19T15:00:00.000Z',
    })],
    fills: [],
    ...completeHistory,
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].status, 'PREVIEW_READY');
  assert.equal(result[0].optionPositionSide, 'SHORT');
  assert.equal(result[0].premiumAmount, 240);
  assert.equal(result[0].premiumCashDelta, 240);
  assert.equal(result[0].openingPremiumPerShare, 2.4);
  assert.equal(result[0].effectiveUnderlyingPrice, 147.6);
  assert.equal(result[0].combinedCashDeltaPreview, -14_760);
  assert.equal(result[0].allocations[0].openingOrderId, 'short-put-open');
  assert.equal(result[0].feesIncluded, false);
  assert.equal(result[0].accountingApplied, false);
});

test('previews long call exercise premium as an addition to share acquisition basis', () => {
  const group = lifecycleGroup({
    type: 'OPEXC',
    symbol: 'AAPL261218C00200000',
    qty: -1,
    underlyingQty: 100,
    strike: 200,
    cashDelta: -20_000,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({
      id: 'long-call-open',
      symbol: 'AAPL261218C00200000',
      side: 'buy',
      qty: 1,
      price: 5,
      at: '2026-11-19T15:00:00.000Z',
    })],
    fills: [],
    ...completeHistory,
  });
  assert.equal(result[0].status, 'PREVIEW_READY');
  assert.equal(result[0].optionPositionSide, 'LONG');
  assert.equal(result[0].premiumAmount, 500);
  assert.equal(result[0].premiumCashDelta, -500);
  assert.equal(result[0].effectiveUnderlyingPrice, 205);
  assert.equal(result[0].combinedCashDeltaPreview, -20_500);
});

test('allocates premium across opening orders in FIFO order and returns the weighted premium basis', () => {
  const group = lifecycleGroup({
    type: 'OPASN',
    symbol: 'AAPL261218P00150000',
    qty: 2,
    underlyingQty: 200,
    strike: 150,
    cashDelta: -30_000,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [
      optionOrder({ id: 'fifo-first', side: 'sell', qty: 1, price: 2, at: '2026-11-17T15:00:00Z' }),
      optionOrder({ id: 'fifo-second', side: 'sell', qty: 1, price: 3, at: '2026-11-18T15:00:00Z' }),
    ],
    fills: [],
    ...completeHistory,
  });
  assert.equal(result[0].status, 'PREVIEW_READY');
  assert.equal(result[0].premiumAmount, 500);
  assert.equal(result[0].openingPremiumPerShare, 2.5);
  assert.equal(result[0].effectiveUnderlyingPrice, 147.5);
  assert.deepEqual(result[0].allocations.map(row => row.openingOrderId), ['fifo-first', 'fifo-second']);
  assert.deepEqual(result[0].allocations.map(row => row.premiumAmount), [200, 300]);
});

test('previews sale proceeds for short call assignment and long put exercise', () => {
  const shortCall = lifecycleGroup({
    id: 'short-call-sale',
    type: 'OPASN',
    symbol: 'AAPL261218C00200000',
    qty: 1,
    underlyingQty: -100,
    strike: 200,
    cashDelta: 20_000,
  });
  const longPut = lifecycleGroup({
    id: 'long-put-sale',
    type: 'OPEXC',
    date: '2026-11-21',
    symbol: 'AAPL261218P00150000',
    qty: -1,
    underlyingQty: -100,
    strike: 150,
    cashDelta: 15_000,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [shortCall, longPut],
    orders: [
      optionOrder({
        id: 'short-call-open',
        symbol: 'AAPL261218C00200000',
        side: 'sell',
        qty: 1,
        price: 2,
        at: '2026-11-18T15:00:00Z',
      }),
      optionOrder({
        id: 'long-put-open',
        symbol: 'AAPL261218P00150000',
        side: 'buy',
        qty: 1,
        price: 5,
        at: '2026-11-18T15:00:00Z',
      }),
    ],
    fills: [],
    ...completeHistory,
  });
  const shortCallPreview = result.find(row => row.optionSymbol === 'AAPL261218C00200000');
  const longPutPreview = result.find(row => row.optionSymbol === 'AAPL261218P00150000');
  assert.ok(shortCallPreview);
  assert.ok(longPutPreview);
  assert.equal(shortCallPreview.status, 'PREVIEW_READY');
  assert.equal(shortCallPreview.premiumCashDelta, 200);
  assert.equal(shortCallPreview.effectiveUnderlyingPrice, 202);
  assert.equal(shortCallPreview.combinedCashDeltaPreview, 20_200);
  assert.equal(longPutPreview.status, 'PREVIEW_READY');
  assert.equal(longPutPreview.premiumCashDelta, -500);
  assert.equal(longPutPreview.effectiveUnderlyingPrice, 145);
  assert.equal(longPutPreview.combinedCashDeltaPreview, 14_500);
});

test('uses fill activities when the fill quantities reconcile to the broker order', () => {
  const group = lifecycleGroup({
    type: 'OPEXC',
    symbol: 'AAPL261218C00200000',
    qty: -1,
    underlyingQty: 100,
    strike: 200,
    cashDelta: -20_000,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({
      id: 'split-fill-order',
      symbol: 'AAPL261218C00200000',
      side: 'buy',
      qty: 1,
      price: 5,
      at: '2026-11-19T15:02:00Z',
    })],
    fills: [
      {
        id: 'fill-a',
        order_id: 'split-fill-order',
        symbol: 'AAPL261218C00200000',
        qty: 0.4,
        price: 4.5,
        transaction_time: '2026-11-19T15:00:00Z',
      },
      {
        id: 'fill-b',
        order_id: 'split-fill-order',
        symbol: 'AAPL261218C00200000',
        qty: 0.6,
        price: 5.5,
        transaction_time: '2026-11-19T15:02:00Z',
      },
    ],
    ...completeHistory,
  });
  assert.equal(result[0].status, 'PREVIEW_READY');
  assert.equal(result[0].premiumAmount, 510);
  assert.equal(result[0].openingPremiumPerShare, 5.1);
  assert.deepEqual(result[0].pricingSources, ['FILL_ACTIVITIES']);
});

test('applies earlier buy-to-close executions before matching a short assignment', () => {
  const group = lifecycleGroup({
    type: 'OPASN',
    symbol: 'AAPL261218P00150000',
    qty: 1,
    underlyingQty: 100,
    strike: 150,
    cashDelta: -15_000,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [
      optionOrder({ id: 'short-two', side: 'sell', qty: 2, price: 2, at: '2026-11-17T15:00:00Z' }),
      optionOrder({ id: 'buy-close-one', side: 'buy', qty: 1, price: 0.5, at: '2026-11-18T15:00:00Z' }),
    ],
    fills: [],
    ...completeHistory,
  });
  assert.equal(result[0].status, 'PREVIEW_READY');
  assert.equal(result[0].premiumAmount, 200);
  assert.equal(result[0].allocations.length, 1);
  assert.equal(result[0].allocations[0].openingOrderId, 'short-two');
  assert.equal(result[0].allocations[0].contracts, 1);
});

test('fails closed when any source history is incomplete', () => {
  const group = lifecycleGroup({
    type: 'OPASN',
    symbol: 'AAPL261218P00150000',
    qty: 1,
    underlyingQty: 100,
    strike: 150,
    cashDelta: -15_000,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({ id: 'short-put-open', side: 'sell', qty: 1, price: 2, at: '2026-11-19T15:00:00Z' })],
    fills: [],
    lifecycleHistoryComplete: true,
    orderHistoryComplete: true,
    fillHistoryComplete: false,
  });
  assert.equal(result[0].status, 'HISTORY_INCOMPLETE');
  assert.ok(result[0].reasons.includes('FILL_HISTORY_INCOMPLETE'));
  assert.equal(result[0].premiumAmount, null);
  assert.equal(result[0].accountingApplied, false);
});

test('fails closed when an option order and its lifecycle event share a date', () => {
  const group = lifecycleGroup({
    type: 'OPASN',
    symbol: 'AAPL261218P00150000',
    qty: 1,
    underlyingQty: 100,
    strike: 150,
    cashDelta: -15_000,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({ id: 'same-day-open', side: 'sell', qty: 1, price: 2, at: '2026-11-20T15:00:00Z' })],
    fills: [],
    ...completeHistory,
  });
  assert.equal(result[0].status, 'SAME_DAY_ORDER_TIME_AMBIGUOUS');
  assert.equal(result[0].premiumAmount, null);
});

test('fails closed when an underlying stock order shares the lifecycle date', () => {
  const group = lifecycleGroup({
    type: 'OPASN',
    symbol: 'AAPL261218P00150000',
    qty: 1,
    underlyingQty: 100,
    strike: 150,
    cashDelta: -15_000,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [{
      id: 'same-day-underlying-order',
      symbol: 'AAPL',
      side: 'buy',
      filled_qty: 10,
      filled_avg_price: 150,
      filled_at: '2026-11-20T15:00:00Z',
      submitted_at: '2026-11-20T14:59:00Z',
    }],
    fills: [],
    ...completeHistory,
  });
  assert.equal(result[0].status, 'SAME_DAY_UNDERLYING_ORDER_AMBIGUOUS');
  assert.equal(result[0].premiumAmount, null);
});

test('fails closed when different option contracts deliver the same underlying on the same date', () => {
  const groups = [
    lifecycleGroup({
      id: 'delivery-put',
      type: 'OPASN',
      symbol: 'AAPL261218P00150000',
      qty: 1,
      underlyingQty: 100,
      strike: 150,
      cashDelta: -15_000,
    }),
    lifecycleGroup({
      id: 'delivery-call',
      type: 'OPASN',
      symbol: 'AAPL261218C00160000',
      qty: 1,
      underlyingQty: -100,
      strike: 160,
      cashDelta: 16_000,
    }),
  ];
  const result = buildOptionLifecycleSettlementPreview({
    groups,
    orders: [
      optionOrder({ id: 'short-put', symbol: 'AAPL261218P00150000', side: 'sell', qty: 1, price: 2, at: '2026-11-18T15:00:00Z' }),
      optionOrder({ id: 'short-call', symbol: 'AAPL261218C00160000', side: 'sell', qty: 1, price: 2, at: '2026-11-18T15:00:00Z' }),
    ],
    fills: [],
    ...completeHistory,
  });
  assert.deepEqual(result.map(row => row.status), [
    'SAME_DAY_UNDERLYING_LIFECYCLE_AMBIGUOUS',
    'SAME_DAY_UNDERLYING_LIFECYCLE_AMBIGUOUS',
  ]);
});

test('fails closed when more than one delivery event for a contract shares a date', () => {
  const groups = [
    lifecycleGroup({
      id: 'delivery-a',
      type: 'OPASN',
      symbol: 'AAPL261218P00150000',
      qty: 1,
      underlyingQty: 100,
      strike: 150,
      cashDelta: -15_000,
    }),
    lifecycleGroup({
      id: 'delivery-b',
      type: 'OPASN',
      symbol: 'AAPL261218P00150000',
      qty: 1,
      underlyingQty: 100,
      strike: 150,
      cashDelta: -15_000,
    }),
  ];
  const result = buildOptionLifecycleSettlementPreview({
    groups,
    orders: [optionOrder({ id: 'short-two', side: 'sell', qty: 2, price: 2, at: '2026-11-17T15:00:00Z' })],
    fills: [],
    ...completeHistory,
  });
  assert.deepEqual(result.map(row => row.status), [
    'SAME_DAY_LIFECYCLE_TIME_AMBIGUOUS',
    'SAME_DAY_LIFECYCLE_TIME_AMBIGUOUS',
  ]);
});

test('refuses to calculate premium basis when broker settlement legs do not validate', () => {
  const group = lifecycleGroup({
    type: 'OPASN',
    symbol: 'AAPL261218P00150000',
    qty: 1,
    underlyingSymbol: 'MSFT',
    underlyingQty: 100,
    strike: 149,
    cashDelta: -14_900,
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({ id: 'short-put-open', side: 'sell', qty: 1, price: 2, at: '2026-11-19T15:00:00Z' })],
    fills: [],
    ...completeHistory,
  });
  assert.equal(result[0].status, 'BROKER_SETTLEMENT_LEGS_NOT_VERIFIED');
  assert.equal(result[0].premiumAmount, null);
});

test('distinguishes no historical opening lot from an insufficient partial lot', () => {
  const group = lifecycleGroup({
    type: 'OPASN',
    symbol: 'AAPL261218P00150000',
    qty: 2,
    underlyingQty: 200,
    strike: 150,
    cashDelta: -30_000,
  });
  const noLot = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [],
    fills: [],
    ...completeHistory,
  });
  assert.equal(noLot[0].status, 'OPTION_LOT_NOT_FOUND');

  const partialLot = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({ id: 'short-one', side: 'sell', qty: 1, price: 2, at: '2026-11-19T15:00:00Z' })],
    fills: [],
    ...completeHistory,
  });
  assert.equal(partialLot[0].status, 'OPTION_LOT_QUANTITY_MISMATCH');
});


function cashSettlementGroup(input: {
  id: string;
  type: 'OPASN' | 'OPEXC';
  symbol: string;
  optionQty: number;
  optionDate?: string;
  cashDate?: string;
  cashDelta: number;
}) {
  return classifyOptionLifecycleActivities([
    {
      activityId: input.id,
      activityType: input.type,
      date: input.optionDate || '2026-11-20',
      symbol: input.symbol,
      qty: input.optionQty,
      netAmount: 0,
      price: null,
      status: 'executed',
      description: 'Index option exercise or assignment',
    },
    {
      activityId: input.id,
      activityType: 'OPCSH',
      date: input.cashDate || '2026-11-21',
      symbol: '',
      qty: 0,
      netAmount: input.cashDelta,
      price: null,
      status: 'executed',
      description: 'Index option cash settlement',
    },
  ])[0];
}

function expiryGroup(input: {
  id: string;
  symbol: string;
  qty: number;
  date?: string;
}) {
  return classifyOptionLifecycleActivities([{
    activityId: input.id,
    activityType: 'OPEXP',
    date: input.date || '2026-11-20',
    symbol: input.symbol,
    qty: input.qty,
    netAmount: 0,
    price: null,
    status: 'executed',
    description: 'Out-of-the-money option expired',
  }])[0];
}


test('rejects impossible calendar dates instead of normalizing lifecycle chronology', () => {
  const symbol = 'AAPL261120P00150000';
  const group = expiryGroup({
    id: 'expiry-invalid-date',
    symbol,
    qty: 1,
    date: '2026-02-30',
  });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({
      id: 'short-put-open',
      symbol,
      side: 'sell',
      qty: 1,
      price: 2,
      at: '2026-02-27T15:00:00Z',
    })],
    fills: [],
    brokerPositions: [],
    asOf: '2026-03-03T12:00:00Z',
    ...completeHistory,
  });
  assert.equal(result[0].status, 'CONTRACT_HISTORY_AMBIGUOUS');
  assert.ok(result[0].reasons.includes('LIFECYCLE_EVENT_DATE_SYMBOL_OR_QUANTITY_INVALID'));
  assert.equal(result[0].optionRealizedPnlPreview, null);
  assert.equal(result[0].accountingApplied, false);
});

test('rejects impossible calendar dates in the broker as-of timestamp', () => {
  const symbol = 'AAPL261120P00150000';
  const group = expiryGroup({ id: 'expiry-invalid-as-of', symbol, qty: 1, date: '2026-11-20' });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({
      id: 'short-put-open',
      symbol,
      side: 'sell',
      qty: 1,
      price: 2,
      at: '2026-11-18T15:00:00Z',
    })],
    fills: [],
    brokerPositions: [],
    asOf: '2026-11-31T12:00:00Z',
    ...completeHistory,
  });
  assert.equal(result[0].status, 'EXPIRATION_NOT_CONFIRMED_BY_NEXT_DAY');
  assert.equal(result[0].optionRealizedPnlPreview, null);
  assert.equal(result[0].accountingApplied, false);
});

test('posts worthless short option expiry only after next-day activity and broker position removal', () => {
  const symbol = 'AAPL261120P00150000';
  const group = expiryGroup({ id: 'expiry-short-put', symbol, qty: 1 });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({
      id: 'short-put-open',
      symbol,
      side: 'sell',
      qty: 1,
      price: 2,
      at: '2026-11-18T15:00:00Z',
    })],
    fills: [],
    brokerPositions: [],
    asOf: '2026-11-21T12:00:00Z',
    ...completeHistory,
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].status, 'PREVIEW_READY');
  assert.equal(result[0].settlementKind, 'WORTHLESS_EXPIRY');
  assert.equal(result[0].optionPositionSide, 'SHORT');
  assert.equal(result[0].optionExitPrice, 0);
  assert.equal(result[0].settlementCashDelta, 0);
  assert.equal(result[0].optionRealizedPnlPreview, 200);
  assert.equal(result[0].premiumAmount, 200);
  assert.equal(result[0].accountingApplied, false);
});

test('posts worthless long option expiry as a premium loss after next-day confirmation', () => {
  const symbol = 'AAPL261120C00150000';
  const group = expiryGroup({ id: 'expiry-long-call', symbol, qty: -1 });
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({
      id: 'long-call-open',
      symbol,
      side: 'buy',
      qty: 1,
      price: 3.25,
      at: '2026-11-18T15:00:00Z',
    })],
    fills: [],
    brokerPositions: [],
    asOf: '2026-11-21T12:00:00Z',
    ...completeHistory,
  });
  assert.equal(result[0].status, 'PREVIEW_READY');
  assert.equal(result[0].optionPositionSide, 'LONG');
  assert.equal(result[0].optionExitPrice, 0);
  assert.equal(result[0].optionRealizedPnlPreview, -325);
});

test('keeps OPEXP in review on expiry day or while broker still reports the option position', () => {
  const symbol = 'AAPL261120P00150000';
  const group = expiryGroup({ id: 'expiry-not-final', symbol, qty: 1 });
  const order = optionOrder({
    id: 'short-put-open',
    symbol,
    side: 'sell',
    qty: 1,
    price: 2,
    at: '2026-11-18T15:00:00Z',
  });
  const sameDay = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [order],
    fills: [],
    brokerPositions: [],
    asOf: '2026-11-20T23:59:00Z',
    ...completeHistory,
  });
  assert.equal(sameDay[0].status, 'EXPIRATION_NOT_CONFIRMED_BY_NEXT_DAY');
  const stillOpen = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [order],
    fills: [],
    brokerPositions: [{
      symbol,
      qty: -1,
      asset_class: 'us_option',
    }],
    asOf: '2026-11-21T12:00:00Z',
    ...completeHistory,
  });
  assert.equal(stillOpen[0].status, 'OPTION_POSITION_STILL_OPEN');
  assert.equal(stillOpen[0].optionRealizedPnlPreview, null);
});

test('previews long SPXW cash settlement using OPCSH on a later broker activity date', () => {
  const symbol = 'SPXW261120C06000000';
  const group = cashSettlementGroup({
    id: 'spx-long-call-cash',
    type: 'OPEXC',
    symbol,
    optionQty: -1,
    cashDelta: 5_000,
  });
  assert.equal(group.classification, 'CASH_SETTLEMENT');
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({
      id: 'spx-long-call-open',
      symbol,
      side: 'buy',
      qty: 1,
      price: 30,
      at: '2026-11-18T15:00:00Z',
    })],
    fills: [],
    brokerPositions: [],
    asOf: '2026-11-22T12:00:00Z',
    ...completeHistory,
  });
  assert.equal(result[0].status, 'PREVIEW_READY');
  assert.equal(result[0].settlementKind, 'CASH_SETTLEMENT');
  assert.equal(result[0].optionPositionSide, 'LONG');
  assert.equal(result[0].optionExitPrice, 50);
  assert.equal(result[0].settlementCashDelta, 5_000);
  assert.equal(result[0].optionRealizedPnlPreview, 2_000);
  assert.equal(result[0].underlyingSymbol, '');
  assert.equal(result[0].underlyingShareDelta, 0);
  assert.equal(result[0].premiumCashDelta, null);
});

test('previews short SPXW cash assignment with cash debit and premium gain', () => {
  const symbol = 'SPXW261120P06000000';
  const group = cashSettlementGroup({
    id: 'spx-short-put-cash',
    type: 'OPASN',
    symbol,
    optionQty: 1,
    cashDelta: -5_000,
  });
  assert.equal(group.classification, 'CASH_SETTLEMENT');
  const result = buildOptionLifecycleSettlementPreview({
    groups: [group],
    orders: [optionOrder({
      id: 'spx-short-put-open',
      symbol,
      side: 'sell',
      qty: 1,
      price: 60,
      at: '2026-11-18T15:00:00Z',
    })],
    fills: [],
    brokerPositions: [],
    asOf: '2026-11-22T12:00:00Z',
    ...completeHistory,
  });
  assert.equal(result[0].status, 'PREVIEW_READY');
  assert.equal(result[0].optionPositionSide, 'SHORT');
  assert.equal(result[0].optionExitPrice, 50);
  assert.equal(result[0].settlementCashDelta, -5_000);
  assert.equal(result[0].optionRealizedPnlPreview, 1_000);
});

test('fails closed for cash settlement with the wrong cash direction or unsupported contract root', () => {
  const longSymbol = 'SPXW261120C06000000';
  const wrongSign = buildOptionLifecycleSettlementPreview({
    groups: [cashSettlementGroup({
      id: 'spx-long-call-wrong-sign',
      type: 'OPEXC',
      symbol: longSymbol,
      optionQty: -1,
      cashDelta: -5_000,
    })],
    orders: [optionOrder({
      id: 'spx-long-call-open',
      symbol: longSymbol,
      side: 'buy',
      qty: 1,
      price: 30,
      at: '2026-11-18T15:00:00Z',
    })],
    fills: [],
    brokerPositions: [],
    asOf: '2026-11-22T12:00:00Z',
    ...completeHistory,
  });
  assert.equal(wrongSign[0].status, 'CASH_SETTLEMENT_SIGN_MISMATCH');

  const unsupportedSymbol = 'AAPL261120C00150000';
  const unsupported = buildOptionLifecycleSettlementPreview({
    groups: [cashSettlementGroup({
      id: 'unsupported-equity-cash',
      type: 'OPEXC',
      symbol: unsupportedSymbol,
      optionQty: -1,
      cashDelta: 5_000,
    })],
    orders: [optionOrder({
      id: 'unsupported-call-open',
      symbol: unsupportedSymbol,
      side: 'buy',
      qty: 1,
      price: 30,
      at: '2026-11-18T15:00:00Z',
    })],
    fills: [],
    brokerPositions: [],
    asOf: '2026-11-22T12:00:00Z',
    ...completeHistory,
  });
  assert.equal(unsupported[0].status, 'CASH_SETTLEMENT_CONTRACT_UNSUPPORTED');
});
