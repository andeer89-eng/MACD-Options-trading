import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseOccOptionSymbol,
  mapAlpacaOrdersToJournalEntries,
  alpacaOrdersToOptionsHistory,
  alpacaOrdersToOptionsSessionLogs,
  selectAlpacaEquityCandidates,
  type AlpacaOrderDTO,
  type AlpacaFillDTO,
  alpacaPositionsToAutomatedPositions,
  alpacaPositionsToOptionsPositions,
  type AlpacaOverviewDTO,
  type AlpacaOptionSettlementPreviewDTO,
} from './alpacaJournalSync.ts';
import { DEFAULT_SETTINGS } from './masterPlanCore.ts';
import type { JournalEntry } from './tradeJournal.ts';
import { initDefaultActiveMemory, ingestTradeEpisode } from './activeLearningEngine.ts';
import { buildEntryMarketContextFromReport } from './entryMarketContext.ts';

function makeSettlementPreview(input: {
  activityId: string;
  optionSymbol: string;
  activityType: 'OPASN' | 'OPEXC';
  optionPositionSide: 'LONG' | 'SHORT';
  contracts: number;
  underlyingShareDelta: number;
  strikePrice: number;
  underlyingExecutionPrice: number;
  underlyingSymbol?: string;
  openingPremiumPerShare: number;
}): AlpacaOptionSettlementPreviewDTO {
  const premiumAmount = input.contracts * input.openingPremiumPerShare * 100;
  const premiumCashDelta = input.optionPositionSide === 'SHORT' ? premiumAmount : -premiumAmount;
  const effectiveUnderlyingPrice = input.underlyingExecutionPrice -
    Math.sign(input.underlyingShareDelta) * premiumCashDelta / Math.abs(input.underlyingShareDelta);
  return {
    activityId: input.activityId,
    date: '2026-11-20',
    optionSymbol: input.optionSymbol,
    activityType: input.activityType,
    settlementKind: 'UNDERLYING_DELIVERY',
    optionPositionSide: input.optionPositionSide,
    contracts: input.contracts,
    underlyingSymbol: input.underlyingSymbol || 'AAPL',
    underlyingShareDelta: input.underlyingShareDelta,
    strikePrice: input.strikePrice,
    underlyingExecutionPrice: input.underlyingExecutionPrice,
    openingPremiumPerShare: input.openingPremiumPerShare,
    premiumAmount,
    premiumCashDelta,
    effectiveUnderlyingPrice,
    combinedCashDeltaPreview: input.underlyingShareDelta > 0
      ? -input.underlyingShareDelta * input.underlyingExecutionPrice + premiumCashDelta
      : Math.abs(input.underlyingShareDelta) * input.underlyingExecutionPrice + premiumCashDelta,
    optionExitPrice: input.openingPremiumPerShare,
    optionRealizedPnlPreview: 0,
    settlementCashDelta: null,
    allocations: [{
      openingOrderId: 'option-open-order',
      contracts: input.contracts,
      openingPremiumPerShare: input.openingPremiumPerShare,
      premiumAmount,
      pricingSource: 'ORDER_FILLED_AVG_PRICE',
    }],
    pricingSources: ['ORDER_FILLED_AVG_PRICE'],
    status: 'PREVIEW_READY',
    reasons: [],
    feesIncluded: false,
    accountingApplied: false,
  };
}

function makeNonDeliverySettlementPreview(input: {
  activityId: string;
  optionSymbol: string;
  activityType: 'OPEXC' | 'OPASN' | 'OPEXP';
  settlementKind: 'CASH_SETTLEMENT' | 'WORTHLESS_EXPIRY';
  optionPositionSide: 'LONG' | 'SHORT';
  contracts: number;
  openingPremiumPerShare: number;
  optionExitPrice: number;
  settlementCashDelta: number;
}): AlpacaOptionSettlementPreviewDTO {
  const premiumAmount = input.contracts * input.openingPremiumPerShare * 100;
  const perSharePnl = input.optionPositionSide === 'LONG'
    ? input.optionExitPrice - input.openingPremiumPerShare
    : input.openingPremiumPerShare - input.optionExitPrice;
  const optionRealizedPnlPreview = perSharePnl * input.contracts * 100;
  return {
    activityId: input.activityId,
    date: '2026-11-21',
    optionSymbol: input.optionSymbol,
    activityType: input.activityType,
    settlementKind: input.settlementKind,
    optionPositionSide: input.optionPositionSide,
    contracts: input.contracts,
    underlyingSymbol: '',
    underlyingShareDelta: 0,
    strikePrice: 0,
    underlyingExecutionPrice: 0,
    openingPremiumPerShare: input.openingPremiumPerShare,
    premiumAmount,
    premiumCashDelta: null,
    effectiveUnderlyingPrice: null,
    combinedCashDeltaPreview: input.settlementCashDelta,
    optionExitPrice: input.optionExitPrice,
    optionRealizedPnlPreview,
    settlementCashDelta: input.settlementCashDelta,
    allocations: [{
      openingOrderId: 'option-open-order',
      contracts: input.contracts,
      openingPremiumPerShare: input.openingPremiumPerShare,
      premiumAmount,
      pricingSource: 'ORDER_FILLED_AVG_PRICE',
    }],
    pricingSources: ['ORDER_FILLED_AVG_PRICE'],
    status: 'PREVIEW_READY',
    reasons: [],
    feesIncluded: false,
    accountingApplied: false,
  };
}

describe('alpacaJournalSync pure logic & FIFO journal ledger mapping', () => {
  it('uses an injected as-of time for deterministic option position expiry and entry-date projections', () => {
    const position = {
      asset_id: 'option-asset',
      symbol: 'AAPL261218P00180000',
      asset_class: 'us_option',
      qty: -1,
      side: 'short' as const,
      avg_entry_price: 2.5,
      current_price: 0.5,
      market_value: -50,
      cost_basis: 250,
      unrealized_pl: 200,
      unrealized_plpc: 80,
      change_today: 0,
    };
    const asOf = new Date('2026-11-28T12:00:00.000Z').getTime();
    const first = alpacaPositionsToOptionsPositions([position], [], 75, asOf)[0];
    const replay = alpacaPositionsToOptionsPositions([position], [], 75, asOf)[0];
    const later = alpacaPositionsToOptionsPositions([position], [], 75, asOf + 86_400_000)[0];
    assert.equal(first.entryDate, '2026-11-28');
    assert.deepEqual(replay, first);
    assert.notEqual(later.dteDaysRemaining, first.dteDaysRemaining);
  });

  it('marks Alpaca option position Greeks and underlying spot unavailable without OPRA evidence', () => {
    const position: AlpacaOverviewDTO['optionPositions'][number] = {
      asset_id: 'option-no-greeks',
      symbol: 'AAPL261218C00180000',
      asset_class: 'us_option',
      qty: 1,
      side: 'long',
      avg_entry_price: 5,
      current_price: 4,
      market_value: 400,
      cost_basis: 500,
      unrealized_pl: 100,
      unrealized_plpc: 0.2,
      change_today: 0,
    };
    const [mapped] = alpacaPositionsToOptionsPositions(
      [position],
      [],
      75,
      Date.parse('2026-11-30T12:00:00.000Z'),
    );
    assert.equal(mapped.greeksAvailable, false);
    assert.equal(mapped.underlyingReferenceAvailable, false);
    assert.equal(mapped.delta, 0);
    assert.equal(mapped.dailyTheta, 0);
    assert.equal(mapped.underlyingCurrentPrice, 0);
    assert.equal(mapped.setupGrade, 'NEUTRAL');
  });

  it('calculates option expiration DTE at New York market close across EST and EDT', () => {
    const basePosition = {
      asset_id: 'option-expiry-test',
      symbol: 'AAPL261218P00180000',
      asset_class: 'us_option',
      qty: -1,
      side: 'short' as const,
      avg_entry_price: 2.5,
      current_price: 0.5,
      market_value: -50,
      cost_basis: 250,
      unrealized_pl: 200,
      unrealized_plpc: 80,
      change_today: 0,
    };
    // 15:30 ET in winter is 20:30 UTC; the 16:00 ET close is 21:00 UTC.
    const winterBeforeClose = alpacaPositionsToOptionsPositions(
      [basePosition], [], 75, Date.parse('2026-12-18T20:30:00.000Z'),
    )[0];
    const winterAfterClose = alpacaPositionsToOptionsPositions(
      [basePosition], [], 75, Date.parse('2026-12-18T21:30:00.000Z'),
    )[0];
    assert.equal(winterBeforeClose.dteDaysRemaining, 1);
    assert.equal(winterAfterClose.dteDaysRemaining, 0);

    const summerPosition = { ...basePosition, symbol: 'AAPL260717P00180000' };
    // 15:30 ET in summer is 19:30 UTC; the 16:00 ET close is 20:00 UTC.
    const summerBeforeClose = alpacaPositionsToOptionsPositions(
      [summerPosition], [], 75, Date.parse('2026-07-17T19:30:00.000Z'),
    )[0];
    const summerAfterClose = alpacaPositionsToOptionsPositions(
      [summerPosition], [], 75, Date.parse('2026-07-17T20:30:00.000Z'),
    )[0];
    assert.equal(summerBeforeClose.dteDaysRemaining, 1);
    assert.equal(summerAfterClose.dteDaysRemaining, 0);
  });

  it('uses an injected as-of time for deterministic Alpaca position/session projections', () => {
    const position = {
      asset_id: 'asset-aapl',
      symbol: 'AAPL',
      asset_class: 'us_equity',
      qty: 2,
      side: 'long' as const,
      avg_entry_price: 100,
      current_price: 110,
      market_value: 220,
      cost_basis: 200,
      unrealized_pl: 20,
      unrealized_plpc: 10,
      change_today: 0.01,
    };
    const first = alpacaPositionsToAutomatedPositions(
      [position], [], [], new Date('2025-01-06T15:00:00.000Z'),
    )[0];
    const replay = alpacaPositionsToAutomatedPositions(
      [position], [], [], new Date('2025-01-06T15:00:00.000Z'),
    )[0];
    const later = alpacaPositionsToAutomatedPositions(
      [position], [], [], new Date('2025-01-07T15:00:00.000Z'),
    )[0];
    assert.equal(first.entryDate, '2025-01-06');
    assert.deepEqual(replay, first);
    assert.equal(later.entryDate, '2025-01-07');
  });

  it('parses OCC option symbols accurately into underlying, expiration, type, and strike', () => {
    const spyPut = parseOccOptionSymbol('SPY261218P00560000');
    assert.equal(spyPut.isOption, true);
    assert.equal(spyPut.underlying, 'SPY');
    assert.equal(spyPut.expiration, '2026-12-18');
    assert.equal(spyPut.optionType, 'PUT');
    assert.equal(spyPut.strike, 560);
    assert.ok(spyPut.formattedContract.includes('SPY'));
    assert.ok(spyPut.formattedContract.includes('560 P'));

    const eq = parseOccOptionSymbol('NVDA');
    assert.equal(eq.isOption, false);
    assert.equal(eq.underlying, 'NVDA');
  });

  it('pairs filled Alpaca stock buy+sell orders FIFO into closed JournalEntry with exact realized P&L', () => {
    const orders = [
      {
        id: 'ord-buy-1',
        symbol: 'NVDA',
        asset_class: 'us_equity',
        side: 'buy' as const,
        qty: 10,
        filled_qty: 10,
        filled_avg_price: 120.0,
        type: 'market',
        time_in_force: 'day',
        limit_price: null,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-10T14:30:00Z',
        filled_at: '2026-11-10T14:30:05Z',
      },
      {
        id: 'ord-sell-1',
        symbol: 'NVDA',
        asset_class: 'us_equity',
        side: 'sell' as const,
        qty: 10,
        filled_qty: 10,
        filled_avg_price: 132.5,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 132.5,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-14T15:00:00Z',
        filled_at: '2026-11-14T15:00:10Z',
      },
    ];

    const result = mapAlpacaOrdersToJournalEntries(orders, [], []);
    assert.equal(result.entries.length, 1);
    const entry = result.entries[0];
    assert.equal(entry.symbol, 'NVDA');
    assert.equal(entry.status, 'CLOSED_WIN');
    assert.equal(entry.entryPrice, 120.0);
    assert.equal(entry.exitPrice, 132.5);
    assert.equal(entry.quantity, 10);
    assert.equal(entry.realizedPnL, 125.0);
    assert.ok(entry.tags.includes('Alpaca Paper'));
    assert.ok(entry.tags.includes('Alpaca Equity'));
    assert.equal(entry.epochId, 'alpaca-paper');
  });

  it('pairs filled Alpaca short OCC Put option sell+buy orders using 100x multiplier', () => {
    const orders = [
      {
        id: 'opt-open-1',
        symbol: 'SPY261218P00560000',
        asset_class: 'us_option',
        side: 'sell' as const,
        qty: 2,
        filled_qty: 2,
        filled_avg_price: 2.5,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 2.5,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-12T15:00:00Z',
        filled_at: '2026-11-12T15:01:00Z',
      },
      {
        id: 'opt-close-1',
        symbol: 'SPY261218P00560000',
        asset_class: 'us_option',
        side: 'buy' as const,
        qty: 2,
        filled_qty: 2,
        filled_avg_price: 0.6,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 0.6,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-17T18:00:00Z',
        filled_at: '2026-11-17T18:00:10Z',
      },
    ];

    const result = mapAlpacaOrdersToJournalEntries(orders, [], []);
    assert.equal(result.entries.length, 1);
    const entry = result.entries[0];
    assert.equal(entry.symbol, 'SPY261218P00560000');
    assert.equal(entry.status, 'CLOSED_WIN');
    // (2.50 - 0.60) * 2 contracts * 100 multiplier = +380.00
    assert.equal(entry.realizedPnL, 380.0);
    assert.ok(entry.tags.includes('Alpaca Paper'));
    assert.ok(entry.tags.includes('Alpaca Options'));

    const optHist = alpacaOrdersToOptionsHistory(orders);
    assert.equal(optHist.length, 1);
    assert.equal(optHist[0].ticker, 'SPY');
    assert.equal(optHist[0].profitDollars, 380.0);
  });


  it('uses individual Alpaca fills to allocate FIFO option exit prices across opening lots', () => {
    const orders = [
      {
        id: 'opt-open-a',
        symbol: 'SPY261218P00560000',
        asset_class: 'us_option',
        side: 'sell' as const,
        qty: 1,
        filled_qty: 1,
        filled_avg_price: 1.0,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 1.0,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-12T15:00:00Z',
        filled_at: '2026-11-12T15:00:01Z',
      },
      {
        id: 'opt-open-b',
        symbol: 'SPY261218P00560000',
        asset_class: 'us_option',
        side: 'sell' as const,
        qty: 1,
        filled_qty: 1,
        filled_avg_price: 3.0,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 3.0,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-12T15:01:00Z',
        filled_at: '2026-11-12T15:01:01Z',
      },
      {
        id: 'opt-close-c',
        symbol: 'SPY261218P00560000',
        asset_class: 'us_option',
        side: 'buy' as const,
        qty: 2,
        filled_qty: 2,
        filled_avg_price: 1.0,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 1.0,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-17T15:00:00Z',
        filled_at: '2026-11-17T15:00:02Z',
      },
    ];
    const fills = [
      {
        id: 'fill-open-a',
        order_id: 'opt-open-a',
        symbol: 'SPY261218P00560000',
        side: 'sell',
        qty: 1,
        price: 1.0,
        transaction_time: '2026-11-12T15:00:01Z',
      },
      {
        id: 'fill-open-b',
        order_id: 'opt-open-b',
        symbol: 'SPY261218P00560000',
        side: 'sell',
        qty: 1,
        price: 3.0,
        transaction_time: '2026-11-12T15:01:01Z',
      },
      {
        id: 'fill-close-a',
        order_id: 'opt-close-c',
        symbol: 'SPY261218P00560000',
        side: 'buy',
        qty: 1,
        price: 0.5,
        transaction_time: '2026-11-17T15:00:01Z',
      },
      {
        id: 'fill-close-b',
        order_id: 'opt-close-c',
        symbol: 'SPY261218P00560000',
        side: 'buy',
        qty: 1,
        price: 1.5,
        transaction_time: '2026-11-17T15:00:02Z',
      },
    ];

    const result = mapAlpacaOrdersToJournalEntries(orders, [], [], null, fills, true);
    const entries = result.entries.sort((a, b) => a.entryPrice - b.entryPrice);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].entryPrice, 1.0);
    assert.equal(entries[0].exitPrice, 0.5);
    assert.equal(entries[0].realizedPnL, 50);
    assert.equal(entries[1].entryPrice, 3.0);
    assert.equal(entries[1].exitPrice, 1.5);
    assert.equal(entries[1].realizedPnL, 150);

    const optionsHistory = alpacaOrdersToOptionsHistory(orders, fills, true)
      .sort((a, b) => a.strike - b.strike || a.profitDollars - b.profitDollars);
    assert.equal(optionsHistory.length, 2);
    assert.deepEqual(optionsHistory.map((trade) => trade.profitDollars).sort((a, b) => a - b), [50, 150]);
  });

  it('classifies option opening and closing actions from the cumulative FIFO fill position', () => {
    const symbol = 'AAPL261218C00180000';
    const rows: Array<{ order: AlpacaOrderDTO; fill: AlpacaFillDTO }> = [
      ['open-long', 'buy', 1, '2026-11-01T10:00:00Z'],
      ['close-long', 'sell', 1, '2026-11-02T10:00:00Z'],
      ['open-short', 'sell', 2, '2026-11-03T10:00:00Z'],
      ['cover-and-reverse', 'buy', 3, '2026-11-04T10:00:00Z'],
    ].map(([id, side, qty, timestamp]) => {
      const orderId = String(id);
      const quantity = Number(qty);
      const order: AlpacaOrderDTO = {
        id: orderId,
        symbol,
        asset_class: 'us_option',
        side: side as 'buy' | 'sell',
        qty: quantity,
        filled_qty: quantity,
        filled_avg_price: 1.25,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 1.25,
        stop_price: null,
        status: 'filled',
        submitted_at: String(timestamp),
        filled_at: String(timestamp),
      };
      const fill: AlpacaFillDTO = {
        id: `fill-${orderId}`,
        order_id: orderId,
        symbol,
        side: String(side),
        qty: quantity,
        price: 1.25,
        transaction_time: String(timestamp),
      };
      return { order, fill };
    });
    const logs = alpacaOrdersToOptionsSessionLogs(
      rows.map(row => row.order),
      rows.map(row => row.fill),
      true,
      true,
    );
    assert.deepEqual(logs.map(log => log.action), [
      'BUY_TO_OPEN',
      'SELL_TO_CLOSE',
      'SELL_TO_OPEN',
      'BUY_TO_CLOSE',
      'BUY_TO_OPEN',
    ]);
    assert.deepEqual(logs.map(log => log.contracts), [1, 1, 2, 2, 1]);
  });

  it('does not infer option open/close semantics from side when broker history is incomplete', () => {
    const order: AlpacaOrderDTO = {
      id: 'incomplete-long-buy',
      symbol: 'AAPL261218C00180000',
      asset_class: 'us_option',
      side: 'buy',
      qty: 1,
      filled_qty: 1,
      filled_avg_price: 1.25,
      type: 'market',
      time_in_force: 'day',
      limit_price: null,
      stop_price: null,
      status: 'filled',
      submitted_at: '2026-11-01T10:00:00Z',
      filled_at: '2026-11-01T10:00:01Z',
    };
    const logs = alpacaOrdersToOptionsSessionLogs([order], [], false, true);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].action, 'UNKNOWN');
  });

  it('falls back to order weighted averages rather than mixing incomplete fills with full-order aggregates', () => {
    const orders = [
      {
        id: 'opt-open-incomplete',
        symbol: 'SPY261218P00560000',
        asset_class: 'us_option',
        side: 'sell' as const,
        qty: 2,
        filled_qty: 2,
        filled_avg_price: 2.0,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 2.0,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-12T15:00:00Z',
        filled_at: '2026-11-12T15:00:01Z',
      },
      {
        id: 'opt-close-incomplete',
        symbol: 'SPY261218P00560000',
        asset_class: 'us_option',
        side: 'buy' as const,
        qty: 2,
        filled_qty: 2,
        filled_avg_price: 1.0,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 1.0,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-17T15:00:00Z',
        filled_at: '2026-11-17T15:00:01Z',
      },
    ];
    const partialFills = [
      {
        id: 'fill-open-partial',
        order_id: 'opt-open-incomplete',
        symbol: 'SPY261218P00560000',
        side: 'sell',
        qty: 1,
        price: 1.5,
        transaction_time: '2026-11-12T15:00:01Z',
      },
      {
        id: 'fill-close-partial',
        order_id: 'opt-close-incomplete',
        symbol: 'SPY261218P00560000',
        side: 'buy',
        qty: 1,
        price: 0.5,
        transaction_time: '2026-11-17T15:00:01Z',
      },
    ];

    const result = mapAlpacaOrdersToJournalEntries(orders, [], [], null, partialFills, false);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].quantity, 2);
    assert.equal(result.entries[0].entryPrice, 2.0);
    assert.equal(result.entries[0].exitPrice, 1.0);
    assert.equal(result.entries[0].realizedPnL, 200);
  });

  it('sync is idempotent and upgrades an OPEN entry to CLOSED without creating duplicates or losing manual notes', () => {
    const existingOpen: JournalEntry = {
      id: 'alpaca_lot_ord-aapl-open',
      symbol: 'AAPL',
      setupType: 'BULLISH_TRIPLE',
      timeframe: '1d',
      status: 'OPEN',
      entryDate: '2026-11-15',
      entryPrice: 220,
      stopLoss: 214,
      targetPrice: 232,
      quantity: 5,
      notes: 'Custom user thesis before exit',
      tags: ['Alpaca Paper', 'Alpaca Equity', 'alpaca-order:ord-aapl-open'],
      executionRating: 5,
      epochId: 'alpaca-paper',
      createdAt: 1763200000000,
    };

    const orders = [
      {
        id: 'ord-aapl-open',
        symbol: 'AAPL',
        asset_class: 'us_equity',
        side: 'buy' as const,
        qty: 5,
        filled_qty: 5,
        filled_avg_price: 220,
        type: 'market',
        time_in_force: 'day',
        limit_price: null,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-15T15:00:00Z',
        filled_at: '2026-11-15T15:00:05Z',
      },
      {
        id: 'ord-aapl-close',
        symbol: 'AAPL',
        asset_class: 'us_equity',
        side: 'sell' as const,
        qty: 5,
        filled_qty: 5,
        filled_avg_price: 230,
        type: 'market',
        time_in_force: 'day',
        limit_price: null,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-19T15:00:00Z',
        filled_at: '2026-11-19T15:00:05Z',
      },
    ];

    const first = mapAlpacaOrdersToJournalEntries(orders, [], [existingOpen]);
    assert.equal(first.entries.length, 1);
    assert.equal(first.entries[0].status, 'CLOSED_WIN');
    assert.equal(first.entries[0].realizedPnL, 50);
    assert.ok(first.entries[0].notes.includes('Custom user thesis before exit'));
    assert.equal(first.entries[0].executionRating, 5);

    // Second run must be an exact no-op with 0 added/updated changes
    const second = mapAlpacaOrdersToJournalEntries(orders, [], first.entries);
    assert.equal(second.entries.length, 1);
    assert.equal(second.addedCount, 0);
    assert.equal(second.updatedCount, 0);
  });

  it('selectAlpacaEquityCandidates enforces real sector exposure cap, blocks stale quotes, and sets deterministic client_order_id', () => {
    const nowMs = Date.UTC(2026, 10, 21, 16, 0, 0);
    const baseOverview: AlpacaOverviewDTO = {
      configured: true,
      mode: 'PAPER',
      paperEndpoint: 'https://paper-api.alpaca.markets',
      message: 'Connected',
      fetchedAt: new Date(nowMs).toISOString(),
      account: {
        id: 'acct-1',
        account_number: 'PA123456',
        status: 'ACTIVE',
        currency: 'USD',
        cash: 65000,
        buying_power: 65000,
        options_buying_power: 65000,
        options_approved_level: 2,
        equity: 100000,
        last_equity: 100000,
        day_pnl: 250,
        day_pnl_pct: 0.25,
        pattern_day_trader: false,
      },
      positions: [],
      equityPositions: [
        {
          asset_id: 'nvda-1',
          symbol: 'NVDA',
          asset_class: 'us_equity',
          qty: 250,
          side: 'long',
          avg_entry_price: 135,
          current_price: 140,
          market_value: 35000, // 35% of $100k in Information Technology > 30% cap
          cost_basis: 33750,
          unrealized_pl: 1250,
          unrealized_plpc: 3.7,
          change_today: 1.1,
        },
      ],
      optionPositions: [],
      orders: [],
      fills: [],
    };

    const marketItems = [
      {
        symbol: 'AAPL', // Information Technology -> must be blocked by 30% sector cap (35% held)
        sector: 'Information Technology',
        currentPrice: 220,
        atr: 4.0,
        fetchedAtMs: nowMs - 60_000,
        setups: [{ type: 'BULLISH_TRIPLE', qualityScore: 88 }],
      },
      {
        symbol: 'JPM', // Financials -> 0% held, but stale quote must block
        sector: 'Financials',
        currentPrice: 210,
        atr: 3.5,
        fetchedAtMs: nowMs - 2 * 60 * 60 * 1000, // 2h old > 45m limit
        setups: [{ type: 'BULLISH_TRIPLE', qualityScore: 86 }],
      },
      {
        symbol: 'XOM', // Energy -> 0% held, fresh quote -> must clear all gates!
        sector: 'Energy',
        currentPrice: 118,
        atr: 2.2,
        fetchedAtMs: nowMs - 120_000,
        setups: [{ type: 'BULLISH_TRIPLE', qualityScore: 85 }],
      },
    ];

    const res = selectAlpacaEquityCandidates(
      baseOverview,
      marketItems,
      { ...DEFAULT_SETTINGS, maxSectorExposurePct: 30, maxRiskPerTradePct: 1.0 },
      5,
      { nowMs }
    );

    assert.equal(res.ordersToPlace.length, 1);
    assert.equal(res.ordersToPlace[0].symbol, 'XOM');
    assert.equal(res.ordersToPlace[0].sector, 'Energy');
    assert.ok(res.ordersToPlace[0].client_order_id.startsWith('trullas_XOM_buy_'));

    const aaplSkip = res.skippedByRiskGates.find((s) => s.symbol === 'AAPL');
    assert.ok(aaplSkip && aaplSkip.reasons.some((r) => r.includes('Sector Exposure Within Cap')));

    const jpmSkip = res.skippedByRiskGates.find((s) => s.symbol === 'JPM');
    assert.ok(jpmSkip && jpmSkip.reasons.some((r) => r.includes('Live & Fresh Market Data')));

    // Re-running when the exact client_order_id already exists in Alpaca orders suppresses duplicate
    const dedupRes = selectAlpacaEquityCandidates(
      {
        ...baseOverview,
        orders: [
          {
            id: 'ord-dup-1',
            client_order_id: res.ordersToPlace[0].client_order_id,
            symbol: 'XOM',
            asset_class: 'us_equity',
            side: 'buy',
            qty: res.ordersToPlace[0].qty,
            filled_qty: 0,
            filled_avg_price: null,
            type: 'market',
            time_in_force: 'day',
            limit_price: null,
            stop_price: null,
            status: 'filled',
            submitted_at: new Date(nowMs).toISOString(),
            filled_at: null,
          },
        ],
      },
      marketItems,
      { ...DEFAULT_SETTINGS, maxSectorExposurePct: 30, maxRiskPerTradePct: 1.0 },
      5,
      { nowMs }
    );
    assert.equal(dedupRes.ordersToPlace.length, 0);
    assert.ok(
      dedupRes.skippedByRiskGates.some(
        (s) => s.symbol === 'XOM' && s.reasons.some((r) => r.includes('idempotency key'))
      )
    );

    // Market Health Crash Defense must block all new BUY candidates regardless of individual setup score
    const crashHealth = {
      isLive: true,
      asOf: '2026-11-22',
      dataSource: 'Test Feed',
      universeCount: 14,
      current: {
        score: 21,
        label: 'Extreme Fear' as const,
        safetyStatus: 'CRASH_DEFENSE' as const,
        allowNewEntries: false,
        sizeMultiplier: 0,
        vix: 31.4,
        vix3m: 28.1,
        vixTermStructure: 'BACKWARDATION' as const,
        spyPrice: 540,
        spyChangePct: -2.4,
        spy5dReturnPct: -5.1,
        netVolumeTodayBillions: -6.2,
        buyingVolumeTodayBillions: 12.1,
        sellingVolumeTodayBillions: 18.3,
        netVolume1MBillions: -14.2,
        buyingVolume1MBillions: 110,
        sellingVolume1MBillions: 124.2,
        buySellRatio1M: 0.89,
        breadthPct: 18,
        momentumScore: 15,
        vixScore: 18,
        volumeScore: 26,
        breadthScore: 25,
        reasons: ['Extreme market fear (Health Score 21/100 < 32)', 'VIX crisis elevation (31.4 >= 28)'],
      },
      snapshots: {
        now: { date: '2026-11-22', score: 21, label: 'Extreme Fear' as const, vix: 31.4, netFlowBillions: -6.2 },
        previousClose: null,
        oneWeekAgo: null,
        oneMonthAgo: null,
        oneYearAgo: null,
      },
      history1M: [],
      history1YCount: 252,
    };

    const crashRes = selectAlpacaEquityCandidates(
      baseOverview,
      marketItems,
      { ...DEFAULT_SETTINGS, maxSectorExposurePct: 30, maxRiskPerTradePct: 1.0 },
      5,
      { nowMs, marketHealth: crashHealth }
    );
    assert.equal(crashRes.ordersToPlace.length, 0);
    assert.equal(crashRes.marketHealthBlocked, true);
    assert.ok(
      crashRes.skippedByRiskGates.some(
        (s) => s.symbol === 'XOM' && s.reasons.some((r) => r.includes('Market Health Crash Defense'))
      )
    );
  });


  it('preserves an OPTION journal lot as pending when the broker position disappears without fill-level closure', () => {
    const orders = [{
      id: 'opt-open-assigned',
      symbol: 'AAPL261218P00190000',
      asset_class: 'us_option',
      side: 'sell' as const,
      qty: 1,
      filled_qty: 1,
      filled_avg_price: 2.4,
      type: 'limit',
      time_in_force: 'day',
      limit_price: 2.4,
      stop_price: null,
      status: 'filled',
      submitted_at: '2026-11-20T14:00:00Z',
      filled_at: '2026-11-20T14:00:05Z',
    }];
    const lifecycle = [{
      id: 'assignment-activity-1',
      activity_type: 'OPASN',
      date: '2026-11-27',
      symbol: 'AAPL261218P00190000',
      qty: 1,
      net_amount: 0,
      price: null,
      status: 'executed',
      description: 'Option assignment',
    }];

    const first = mapAlpacaOrdersToJournalEntries(
      orders,
      [],
      [],
      null,
      [],
      true,
      lifecycle,
      true,
    );
    assert.equal(first.entries.length, 1);
    assert.equal(first.entries[0].status, 'OPEN');
    assert.equal(first.entries[0].exitPrice, undefined);
    assert.equal(first.entries[0].realizedPnL, undefined);
    assert.ok(first.entries[0].tags.includes('OPTION_LIFECYCLE_ACCOUNTING_PENDING'));
    assert.ok(first.entries[0].tags.includes('option-lifecycle-review:ASSIGNMENT_NOT_ACCOUNTED'));
    assert.match(first.entries[0].notes, /no fill-level close price/i);
    assert.equal(first.optionLifecycleReview.historyComplete, true);
    assert.equal(first.optionLifecycleReview.pendingLotCount, 1);
    assert.equal(first.optionLifecycleReview.pendingLots[0].activityTypes[0], 'OPASN');

    const replay = mapAlpacaOrdersToJournalEntries(
      orders,
      [],
      first.entries,
      null,
      [],
      true,
      lifecycle,
      true,
    );
    assert.equal(replay.entries.length, 1);
    assert.equal(replay.addedCount, 0);
    assert.equal(replay.updatedCount, 0);
    assert.equal(replay.optionLifecycleReview.pendingLotCount, 1);
  });

  it('does not silently classify a missing OPTION contract as expired when lifecycle history is incomplete', () => {
    const orders = [{
      id: 'opt-open-expiry-pending',
      symbol: 'SPY261120P00560000',
      asset_class: 'us_option',
      side: 'sell' as const,
      qty: 1,
      filled_qty: 1,
      filled_avg_price: 1.8,
      type: 'limit',
      time_in_force: 'day',
      limit_price: 1.8,
      stop_price: null,
      status: 'filled',
      submitted_at: '2026-11-10T14:00:00Z',
      filled_at: '2026-11-10T14:00:05Z',
    }];
    const lifecycle = [{
      id: 'expiry-activity-1',
      activity_type: 'OPEXP',
      date: '2026-11-20',
      symbol: 'SPY261120P00560000',
      qty: 1,
      net_amount: 0,
      price: null,
      status: 'executed',
      description: 'Option expiration',
    }];

    const result = mapAlpacaOrdersToJournalEntries(
      orders,
      [],
      [],
      null,
      [],
      true,
      lifecycle,
      false,
    );
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].status, 'OPEN');
    assert.equal(result.entries[0].realizedPnL, undefined);
    assert.ok(result.entries[0].tags.includes('OPTION_LIFECYCLE_ACCOUNTING_PENDING'));
    assert.ok(result.entries[0].tags.includes('option-lifecycle-review:SOURCE_HISTORY_INCOMPLETE'));
    assert.equal(result.optionLifecycleReview.pendingLots[0].reason, 'SOURCE_HISTORY_INCOMPLETE');
  });

  it('resolves an OPTION lifecycle-pending marker only when a broker closing fill completes the FIFO lot', () => {
    const existing: JournalEntry = {
      id: 'alpaca_lot_opt-open-resolve',
      symbol: 'AAPL261218P00190000',
      setupType: 'BEARISH_TRIPLE',
      timeframe: '1d',
      status: 'OPEN',
      entryDate: '2026-11-20',
      entryPrice: 2.4,
      stopLoss: 2.5,
      targetPrice: 2.0,
      quantity: 1,
      notes: 'Original short put thesis',
      tags: [
        'Alpaca Paper',
        'Alpaca Options',
        'alpaca-order:opt-open-resolve',
        'OPTION_LIFECYCLE_ACCOUNTING_PENDING',
        'option-lifecycle-review:ASSIGNMENT_NOT_ACCOUNTED',
      ],
      executionRating: 4,
      epochId: 'alpaca-paper',
      createdAt: Date.UTC(2026, 10, 20),
    };
    const orders = [
      {
        id: 'opt-open-resolve',
        symbol: 'AAPL261218P00190000',
        asset_class: 'us_option',
        side: 'sell' as const,
        qty: 1,
        filled_qty: 1,
        filled_avg_price: 2.4,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 2.4,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-20T14:00:00Z',
        filled_at: '2026-11-20T14:00:05Z',
      },
      {
        id: 'opt-close-resolve',
        symbol: 'AAPL261218P00190000',
        asset_class: 'us_option',
        side: 'buy' as const,
        qty: 1,
        filled_qty: 1,
        filled_avg_price: 0.8,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 0.8,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-27T14:00:00Z',
        filled_at: '2026-11-27T14:00:05Z',
      },
    ];
    const result = mapAlpacaOrdersToJournalEntries(
      orders,
      [],
      [existing],
      null,
      [],
      true,
      [],
      true,
    );
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0].status, 'CLOSED_WIN');
    assert.equal(result.entries[0].realizedPnL, 160);
    assert.equal(result.entries[0].tags.includes('OPTION_LIFECYCLE_ACCOUNTING_PENDING'), false);
    assert.match(result.entries[0].notes, /review resolved/i);
  });

  it('handles partial closes cleanly without ID collision and prunes closed alpaca_pos fallback records', () => {
    const existingOpen: JournalEntry = {
      id: 'alpaca_lot_ord-adbe-1',
      symbol: 'ADBE',
      setupType: 'BULLISH_TRIPLE',
      timeframe: '1d',
      status: 'OPEN',
      entryDate: '2026-11-20',
      entryPrice: 224.52,
      stopLoss: 215.54,
      targetPrice: 242.48,
      quantity: 10,
      notes: 'Original 10 sh ADBE open lot',
      tags: ['Alpaca Paper', 'Alpaca Equity', 'alpaca-order:ord-adbe-1'],
      executionRating: 4,
      epochId: 'alpaca-paper',
      createdAt: 1763640000000,
    };
    const staleFallback: JournalEntry = {
      id: 'alpaca_pos_stale-xyz',
      symbol: 'XYZ',
      setupType: 'BULLISH_TRIPLE',
      timeframe: '1d',
      status: 'OPEN',
      entryDate: '2026-11-18',
      entryPrice: 50,
      stopLoss: 48,
      targetPrice: 54,
      quantity: 5,
      notes: 'Stale fallback position already closed on Alpaca',
      tags: ['Alpaca Paper', 'Alpaca Equity'],
      executionRating: 4,
      epochId: 'alpaca-paper',
      createdAt: 1763500000000,
    };

    const orders = [
      {
        id: 'ord-adbe-1',
        symbol: 'ADBE',
        asset_class: 'us_equity',
        side: 'buy' as const,
        qty: 10,
        filled_qty: 10,
        filled_avg_price: 224.52,
        type: 'market',
        time_in_force: 'day',
        limit_price: null,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-20T14:30:00Z',
        filled_at: '2026-11-20T14:30:05Z',
      },
      {
        id: 'ord-adbe-partial-sell',
        symbol: 'ADBE',
        asset_class: 'us_equity',
        side: 'sell' as const,
        qty: 4,
        filled_qty: 4,
        filled_avg_price: 234.52,
        type: 'market',
        time_in_force: 'day',
        limit_price: null,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-21T15:00:00Z',
        filled_at: '2026-11-21T15:00:05Z',
      },
    ];

    const positions = [
      {
        asset_id: 'asset-adbe',
        symbol: 'ADBE',
        asset_class: 'us_equity',
        qty: 6,
        side: 'long' as const,
        avg_entry_price: 224.52,
        current_price: 235.0,
        market_value: 1410,
        cost_basis: 1347.12,
        unrealized_pl: 62.88,
        unrealized_plpc: 4.67,
        change_today: 0.5,
      },
    ];

    const res = mapAlpacaOrdersToJournalEntries(orders, positions, [existingOpen, staleFallback]);
    assert.equal(res.entries.length, 2, 'Should keep 1 closed 4sh slice and 1 open 6sh remainder, pruning stale XYZ');
    const closedSlice = res.entries.find((e) => e.status === 'CLOSED_WIN');
    const openRemainder = res.entries.find((e) => e.status === 'OPEN');
    assert.ok(closedSlice);
    assert.ok(openRemainder);
    assert.equal(closedSlice.quantity, 4);
    assert.equal(closedSlice.realizedPnL, 40);
    assert.equal(openRemainder.quantity, 6);
    assert.equal(openRemainder.id, 'alpaca_lot_ord-adbe-1');
    assert.equal(res.entries.some((e) => e.symbol === 'XYZ'), false);
  });

  it('selectAlpacaEquityCandidates integrates activeMemory regime gating, scales qty, and attaches entryMarketContext', () => {
    const nowMs = Date.UTC(2026, 10, 21, 16, 0, 0);
    const neutralHealth = {
      isLive: true,
      asOf: '2026-11-21',
      dataSource: 'Test Feed',
      universeCount: 14,
      current: {
        score: 54,
        label: 'Neutral' as const,
        safetyStatus: 'SAFE_RISK_ON' as const,
        allowNewEntries: true,
        sizeMultiplier: 1.0,
        vix: 17.4,
        vix3m: 19.1,
        vixTermStructure: 'CONTANGO' as const,
        spyPrice: 595,
        spyChangePct: 0.3,
        spy5dReturnPct: 1.0,
        netVolumeTodayBillions: 1.5,
        buyingVolumeTodayBillions: 14,
        sellingVolumeTodayBillions: 12.5,
        netVolume1MBillions: 5.2,
        buyingVolume1MBillions: 115,
        sellingVolume1MBillions: 109.8,
        buySellRatio1M: 1.05,
        breadthPct: 60,
        momentumScore: 55,
        vixScore: 58,
        volumeScore: 52,
        breadthScore: 55,
        reasons: ['Healthy Neutral regime'],
      },
      snapshots: {
        now: { date: '2026-11-21', score: 54, label: 'Neutral' as const, vix: 17.4, netFlowBillions: 1.5 },
        previousClose: null,
        oneWeekAgo: null,
        oneMonthAgo: null,
        oneYearAgo: null,
      },
      history1M: [],
      history1YCount: 252,
    };

    const neutralCtx = buildEntryMarketContextFromReport(neutralHealth, {
      entryDate: '2026-11-15',
      initialRiskDollars: 100,
      assetMode: 'EQUITY',
    });

    let memory = initDefaultActiveMemory();
    for (let i = 0; i < 6; i++) {
      memory = ingestTradeEpisode(memory, {
        symbol: `LOSS${i}`,
        setupType: 'BULLISH TRIPLE',
        direction: 'BULLISH',
        assetMode: 'EQUITY',
        entryPrice: 100,
        exitPrice: 94,
        pnl: -150,
        pnlPercent: -6,
        qualityScore: 76,
        atrPercent: 2.5,
        exitReason: 'STOP LOSS',
        entryMarketContext: neutralCtx,
        initialRiskDollars: 100,
      }).updatedState;
    }

    const overview: AlpacaOverviewDTO = {
      configured: true,
      mode: 'PAPER',
      paperEndpoint: 'https://paper-api.alpaca.markets',
      message: 'Connected',
      fetchedAt: new Date(nowMs).toISOString(),
      account: {
        id: 'acct-1',
        account_number: 'PA123456',
        status: 'ACTIVE',
        currency: 'USD',
        cash: 100000,
        buying_power: 100000,
        options_buying_power: 100000,
        options_approved_level: 2,
        equity: 100000,
        last_equity: 100000,
        day_pnl: 0,
        day_pnl_pct: 0,
        pattern_day_trader: false,
      },
      positions: [],
      equityPositions: [],
      optionPositions: [],
      orders: [],
      fills: [],
    };

    const marketItems = [
      {
        symbol: 'XOM',
        sector: 'Energy',
        currentPrice: 118,
        atr: 2.2,
        fetchedAtMs: nowMs - 60_000,
        setups: [{ type: 'BULLISH_TRIPLE', qualityScore: 73 }], // fails elevated adaptive threshold
      },
      {
        symbol: 'CVX',
        sector: 'Energy',
        currentPrice: 155,
        atr: 2.8,
        fetchedAtMs: nowMs - 60_000,
        setups: [{ type: 'BULLISH_TRIPLE', qualityScore: 88 }], // passes and gets throttled size & context attached
      },
    ];

    const res = selectAlpacaEquityCandidates(
      overview,
      marketItems,
      { ...DEFAULT_SETTINGS, maxSectorExposurePct: 40, maxRiskPerTradePct: 1.0 },
      5,
      { nowMs, marketHealth: neutralHealth, activeMemory: memory }
    );

    assert.equal(res.ordersToPlace.length, 1);
    assert.equal(res.ordersToPlace[0].symbol, 'CVX');
    assert.ok((res.ordersToPlace[0].regimeMultiplier ?? 1) < 1.0);
    assert.equal(res.ordersToPlace[0].entryMarketContext?.sentimentLabel, 'Neutral');
    assert.ok((res.ordersToPlace[0].initialRiskDollars ?? 0) > 0);

    const xomSkip = res.skippedByRiskGates.find((s) => s.symbol === 'XOM');
    assert.ok(xomSkip);
    assert.equal(xomSkip.setupType, 'BULLISH_TRIPLE');
    assert.equal(xomSkip.signalPrice, 118);
    assert.ok(xomSkip.reasons.some((r) => r.includes('Active Memory Guard')));
  });
  it('posts a verified short PUT assignment to stock basis once and replays idempotently', () => {
    const optionSymbol = 'AAPL261218P00150000';
    const orders = [{
      id: 'option-open-order',
      symbol: optionSymbol,
      asset_class: 'us_option',
      side: 'sell' as const,
      qty: 1,
      filled_qty: 1,
      filled_avg_price: 2,
      type: 'limit',
      time_in_force: 'day',
      limit_price: 2,
      stop_price: null,
      status: 'filled',
      submitted_at: '2026-11-19T14:00:00Z',
      filled_at: '2026-11-19T14:00:05Z',
    }];
    const positions = [{
      asset_id: 'aapl-assigned',
      symbol: 'AAPL',
      asset_class: 'us_equity',
      qty: 100,
      side: 'long' as const,
      avg_entry_price: 150,
      current_price: 151,
      market_value: 15100,
      cost_basis: 15000,
      unrealized_pl: 100,
      unrealized_plpc: 0.67,
      change_today: 0,
    }];
    const lifecycle = [
      {
        id: 'assignment-short-put',
        activity_type: 'OPASN',
        date: '2026-11-20',
        symbol: optionSymbol,
        qty: 1,
        net_amount: 0,
        price: null,
        status: 'executed',
        description: 'Short put assignment',
      },
      {
        id: 'assignment-short-put',
        activity_type: 'OPTRD',
        date: '2026-11-20',
        symbol: 'AAPL',
        qty: 100,
        net_amount: -15000,
        price: 150,
        status: 'executed',
        description: 'Underlying shares acquired',
      },
    ];
    const preview = makeSettlementPreview({
      activityId: 'assignment-short-put',
      optionSymbol,
      activityType: 'OPASN',
      optionPositionSide: 'SHORT',
      contracts: 1,
      underlyingShareDelta: 100,
      strikePrice: 150,
      underlyingExecutionPrice: 150,
      openingPremiumPerShare: 2,
    });

    const first = mapAlpacaOrdersToJournalEntries(
      orders, positions, [], null, [], true, lifecycle, true, [preview], true,
    );
    const optionEntry = first.entries.find(entry => entry.symbol === optionSymbol);
    const stockEntry = first.entries.find(entry => entry.symbol === 'AAPL');
    assert.ok(optionEntry);
    assert.ok(stockEntry);
    assert.equal(optionEntry.status, 'BREAKEVEN');
    assert.equal(optionEntry.entryPrice, 2);
    assert.equal(optionEntry.exitPrice, 2);
    assert.equal(optionEntry.realizedPnL, 0);
    assert.ok(optionEntry.tags.includes('OPTION_LIFECYCLE_SETTLED'));
    assert.ok(optionEntry.tags.includes('alpaca-lifecycle-close:assignment-short-put'));
    assert.equal(optionEntry.tags.includes('OPTION_LIFECYCLE_ACCOUNTING_PENDING'), false);
    assert.equal(stockEntry.status, 'OPEN');
    assert.equal(stockEntry.quantity, 100);
    assert.equal(stockEntry.entryPrice, 148);
    assert.ok(stockEntry.tags.includes('OPTION_LIFECYCLE_UNDERLYING_DELIVERY'));
    assert.ok(stockEntry.tags.includes('alpaca-lifecycle:assignment-short-put'));
    assert.equal(first.optionLifecycleReview.pendingLotCount, 0);
    assert.equal(first.optionLifecycleSettlementAppliedCount, 1);

    const replay = mapAlpacaOrdersToJournalEntries(
      orders, positions, first.entries, null, [], true, lifecycle, true, [preview], true,
    );
    assert.equal(replay.entries.length, first.entries.length);
    assert.equal(replay.addedCount, 0);
    assert.equal(replay.updatedCount, 0);
    assert.equal(replay.optionLifecycleSettlementAppliedCount, 1);
    assert.equal(replay.entries.filter(entry => entry.symbol === 'AAPL').length, 1);
    assert.equal(replay.entries.filter(entry => entry.symbol === optionSymbol).length, 1);
  });

  it('transfers short CALL assignment premium into equity sale proceeds and realizes equity FIFO P&L', () => {
    const optionSymbol = 'AAPL261218C00160000';
    const orders = [
      {
        id: 'stock-open-order',
        symbol: 'AAPL',
        asset_class: 'us_equity',
        side: 'buy' as const,
        qty: 100,
        filled_qty: 100,
        filled_avg_price: 140,
        type: 'market',
        time_in_force: 'day',
        limit_price: null,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-18T14:00:00Z',
        filled_at: '2026-11-18T14:00:05Z',
      },
      {
        id: 'option-open-order',
        symbol: optionSymbol,
        asset_class: 'us_option',
        side: 'sell' as const,
        qty: 1,
        filled_qty: 1,
        filled_avg_price: 2,
        type: 'limit',
        time_in_force: 'day',
        limit_price: 2,
        stop_price: null,
        status: 'filled',
        submitted_at: '2026-11-19T14:00:00Z',
        filled_at: '2026-11-19T14:00:05Z',
      },
    ];
    const lifecycle = [
      {
        id: 'assignment-short-call',
        activity_type: 'OPASN',
        date: '2026-11-20',
        symbol: optionSymbol,
        qty: 1,
        net_amount: 0,
        price: null,
        status: 'executed',
        description: 'Short call assignment',
      },
      {
        id: 'assignment-short-call',
        activity_type: 'OPTRD',
        date: '2026-11-20',
        symbol: 'AAPL',
        qty: -100,
        net_amount: 16000,
        price: 160,
        status: 'executed',
        description: 'Underlying shares sold',
      },
    ];
    const preview = makeSettlementPreview({
      activityId: 'assignment-short-call',
      optionSymbol,
      activityType: 'OPASN',
      optionPositionSide: 'SHORT',
      contracts: 1,
      underlyingShareDelta: -100,
      strikePrice: 160,
      underlyingExecutionPrice: 160,
      openingPremiumPerShare: 2,
    });
    const result = mapAlpacaOrdersToJournalEntries(
      orders, [], [], null, [], true, lifecycle, true, [preview], true,
    );
    const optionEntry = result.entries.find(entry => entry.symbol === optionSymbol);
    const stockEntry = result.entries.find(entry => entry.symbol === 'AAPL');
    assert.ok(optionEntry);
    assert.ok(stockEntry);
    assert.equal(optionEntry.status, 'BREAKEVEN');
    assert.equal(optionEntry.realizedPnL, 0);
    assert.equal(optionEntry.tags.includes('OPTION_LIFECYCLE_ACCOUNTING_PENDING'), false);
    assert.equal(stockEntry.status, 'CLOSED_WIN');
    assert.equal(stockEntry.quantity, 100);
    assert.equal(stockEntry.entryPrice, 140);
    assert.equal(stockEntry.exitPrice, 162);
    assert.equal(stockEntry.realizedPnL, 2200);
    assert.ok(stockEntry.tags.includes('alpaca-lifecycle-close:assignment-short-call'));
    assert.equal(result.optionLifecycleSettlementAppliedCount, 1);
  });

  it('transfers long CALL exercise premium into acquired equity basis without option double-counting', () => {
    const optionSymbol = 'AAPL261218C00150000';
    const orders = [{
      id: 'long-call-open-order',
      symbol: optionSymbol,
      asset_class: 'us_option',
      side: 'buy' as const,
      qty: 1,
      filled_qty: 1,
      filled_avg_price: 5,
      type: 'limit',
      time_in_force: 'day',
      limit_price: 5,
      stop_price: null,
      status: 'filled',
      submitted_at: '2026-11-19T14:00:00Z',
      filled_at: '2026-11-19T14:00:05Z',
    }];
    const positions = [{
      asset_id: 'aapl-exercised',
      symbol: 'AAPL',
      asset_class: 'us_equity',
      qty: 100,
      side: 'long' as const,
      avg_entry_price: 150,
      current_price: 151,
      market_value: 15100,
      cost_basis: 15000,
      unrealized_pl: 100,
      unrealized_plpc: 0.67,
      change_today: 0,
    }];
    const lifecycle = [
      {
        id: 'exercise-long-call',
        activity_type: 'OPEXC',
        date: '2026-11-20',
        symbol: optionSymbol,
        qty: -1,
        net_amount: 0,
        price: null,
        status: 'executed',
        description: 'Long call exercise',
      },
      {
        id: 'exercise-long-call',
        activity_type: 'OPTRD',
        date: '2026-11-20',
        symbol: 'AAPL',
        qty: 100,
        net_amount: -15000,
        price: 150,
        status: 'executed',
        description: 'Underlying shares acquired',
      },
    ];
    const preview = makeSettlementPreview({
      activityId: 'exercise-long-call',
      optionSymbol,
      activityType: 'OPEXC',
      optionPositionSide: 'LONG',
      contracts: 1,
      underlyingShareDelta: 100,
      strikePrice: 150,
      underlyingExecutionPrice: 150,
      openingPremiumPerShare: 5,
    });
    const result = mapAlpacaOrdersToJournalEntries(
      orders, positions, [], null, [], true, lifecycle, true, [preview], true,
    );
    const optionEntry = result.entries.find(entry => entry.symbol === optionSymbol);
    const stockEntry = result.entries.find(entry => entry.symbol === 'AAPL');
    assert.ok(optionEntry);
    assert.ok(stockEntry);
    assert.equal(optionEntry.status, 'BREAKEVEN');
    assert.equal(optionEntry.entryPrice, 5);
    assert.equal(optionEntry.exitPrice, 5);
    assert.equal(optionEntry.realizedPnL, 0);
    assert.ok(optionEntry.tags.includes('OPTION_LIFECYCLE_SETTLED'));
    assert.equal(stockEntry.status, 'OPEN');
    assert.equal(stockEntry.quantity, 100);
    assert.equal(stockEntry.entryPrice, 155);
    assert.ok(stockEntry.tags.includes('alpaca-lifecycle:exercise-long-call'));
    assert.equal(result.optionLifecycleReview.pendingLotCount, 0);
    assert.equal(result.optionLifecycleSettlementAppliedCount, 1);
  });

  it('does not post a FIFO settlement preview when ledger integrity is unverified', () => {
    const optionSymbol = 'AAPL261218P00150000';
    const orders = [{
      id: 'option-open-order',
      symbol: optionSymbol,
      asset_class: 'us_option',
      side: 'sell' as const,
      qty: 1,
      filled_qty: 1,
      filled_avg_price: 2,
      type: 'limit',
      time_in_force: 'day',
      limit_price: 2,
      stop_price: null,
      status: 'filled',
      submitted_at: '2026-11-19T14:00:00Z',
      filled_at: '2026-11-19T14:00:05Z',
    }];
    const lifecycle = [{
      id: 'assignment-unverified',
      activity_type: 'OPASN',
      date: '2026-11-20',
      symbol: optionSymbol,
      qty: 1,
      net_amount: 0,
      price: null,
      status: 'executed',
      description: 'Unverified assignment',
    }];
    const preview = makeSettlementPreview({
      activityId: 'assignment-unverified',
      optionSymbol,
      activityType: 'OPASN',
      optionPositionSide: 'SHORT',
      contracts: 1,
      underlyingShareDelta: 100,
      strikePrice: 150,
      underlyingExecutionPrice: 150,
      openingPremiumPerShare: 2,
    });
    const result = mapAlpacaOrdersToJournalEntries(
      orders, [], [], null, [], true, lifecycle, true, [preview], false,
    );
    const optionEntry = result.entries.find(entry => entry.symbol === optionSymbol);
    assert.ok(optionEntry);
    assert.equal(optionEntry.status, 'OPEN');
    assert.ok(optionEntry.tags.includes('OPTION_LIFECYCLE_ACCOUNTING_PENDING'));
    assert.equal(result.entries.some(entry => entry.symbol === 'AAPL'), false);
    assert.equal(result.optionLifecycleSettlementAppliedCount, 0);
  });

  it('closes worthless short OPTION expiry at zero and realizes the opening premium once', () => {
    const symbol = 'AAPL261120P00150000';
    const orders = [{
      id: 'short-expiry-open',
      symbol,
      asset_class: 'us_option',
      side: 'sell' as const,
      qty: 1,
      filled_qty: 1,
      filled_avg_price: 2,
      type: 'limit',
      time_in_force: 'day',
      limit_price: 2,
      stop_price: null,
      status: 'filled',
      submitted_at: '2026-11-18T14:00:00Z',
      filled_at: '2026-11-18T14:00:05Z',
    }];
    const preview = makeNonDeliverySettlementPreview({
      activityId: 'expiry-short-put',
      optionSymbol: symbol,
      activityType: 'OPEXP',
      settlementKind: 'WORTHLESS_EXPIRY',
      optionPositionSide: 'SHORT',
      contracts: 1,
      openingPremiumPerShare: 2,
      optionExitPrice: 0,
      settlementCashDelta: 0,
    });
    const result = mapAlpacaOrdersToJournalEntries(
      orders, [], [], null, [], true,
      [{ id: 'expiry-short-put', activity_type: 'OPEXP', date: '2026-11-20', symbol, qty: 1,
        net_amount: 0, price: null, status: 'executed', description: 'OTM expiry' }],
      true, [preview], true,
    );
    const entry = result.entries.find(row => row.symbol === symbol);
    assert.ok(entry);
    assert.equal(entry.status, 'CLOSED_WIN');
    assert.equal(entry.entryPrice, 2);
    assert.equal(entry.exitPrice, 0);
    assert.equal(entry.realizedPnL, 200);
    assert.ok(entry.tags.includes('OPTION_LIFECYCLE_EXPIRED_WORTHLESS'));
    assert.ok(entry.tags.includes('option-lifecycle-expiry:expiry-short-put'));
    assert.equal(entry.tags.includes('OPTION_LIFECYCLE_ACCOUNTING_PENDING'), false);
    assert.equal(result.optionLifecycleSettlementAppliedCount, 1);
  });

  it('closes long index OPTION cash settlement at OPCSH value and realizes net premium P&L', () => {
    const symbol = 'SPXW261120C06000000';
    const orders = [{
      id: 'spx-cash-long-open',
      symbol,
      asset_class: 'us_option',
      side: 'buy' as const,
      qty: 1,
      filled_qty: 1,
      filled_avg_price: 30,
      type: 'limit',
      time_in_force: 'day',
      limit_price: 30,
      stop_price: null,
      status: 'filled',
      submitted_at: '2026-11-18T14:00:00Z',
      filled_at: '2026-11-18T14:00:05Z',
    }];
    const preview = makeNonDeliverySettlementPreview({
      activityId: 'spx-cash-long',
      optionSymbol: symbol,
      activityType: 'OPEXC',
      settlementKind: 'CASH_SETTLEMENT',
      optionPositionSide: 'LONG',
      contracts: 1,
      openingPremiumPerShare: 30,
      optionExitPrice: 50,
      settlementCashDelta: 5_000,
    });
    const result = mapAlpacaOrdersToJournalEntries(
      orders, [], [], null, [], true,
      [
        { id: 'spx-cash-long', activity_type: 'OPEXC', date: '2026-11-20', symbol, qty: -1,
          net_amount: 0, price: null, status: 'executed', description: 'Index option exercise' },
        { id: 'spx-cash-long', activity_type: 'OPCSH', date: '2026-11-21', symbol: '', qty: 0,
          net_amount: 5_000, price: null, status: 'executed', description: 'Index cash settlement' },
      ],
      true, [preview], true,
    );
    const entry = result.entries.find(row => row.symbol === symbol);
    assert.ok(entry);
    assert.equal(entry.status, 'CLOSED_WIN');
    assert.equal(entry.entryPrice, 30);
    assert.equal(entry.exitPrice, 50);
    assert.equal(entry.realizedPnL, 2_000);
    assert.ok(entry.tags.includes('OPTION_LIFECYCLE_CASH_SETTLED'));
    assert.ok(entry.tags.includes('option-lifecycle-cash-settlement:spx-cash-long'));
    assert.equal(result.optionLifecycleSettlementAppliedCount, 1);
  });

});


