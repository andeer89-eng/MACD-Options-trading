import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateImplementationShortfall,
  type ShadowExecutionReference,
} from './implementationShortfallMonitor.ts';
import type { AlpacaOrderItem } from './alpaca.ts';

test('evaluateImplementationShortfall calculates separate STOCK vs OPTION signed shortfall bps and USD', () => {
  const baseMs = Date.parse('2026-06-01T14:30:00.000Z');
  const proposals: ShadowExecutionReference[] = [
    {
      decisionId: 'dec-stock-1',
      botId: 'STOCK_BOT',
      assetClass: 'STOCK',
      symbol: 'AAPL',
      action: 'BUY',
      intendedQty: 50,
      arrivalPrice: 200.0,
      expectedHalfSpreadBps: 2,
      createdAtMs: baseMs,
    },
    {
      decisionId: 'dec-opt-1',
      botId: 'OPTION_BOT',
      assetClass: 'OPTION',
      symbol: 'AAPL',
      contractId: 'AAPL260619P00190000',
      action: 'SELL',
      intendedQty: 2,
      arrivalPrice: 3.5,
      expectedHalfSpreadBps: 40,
      createdAtMs: baseMs + 5_000,
    },
  ];

  const orders: AlpacaOrderItem[] = [
    {
      id: 'ord-1',
      client_order_id: 'dec-stock-1',
      symbol: 'AAPL',
      asset_class: 'us_equity',
      side: 'buy',
      qty: 50,
      filled_qty: 50,
      filled_avg_price: 200.2, // +10 bps adverse slippage on buy -> +$10
      type: 'limit',
      time_in_force: 'day',
      limit_price: 200.5,
      stop_price: null,
      status: 'filled',
      submitted_at: new Date(baseMs + 2_000).toISOString(),
      filled_at: new Date(baseMs + 3_000).toISOString(),
    },
    {
      id: 'ord-2',
      symbol: 'AAPL260619P00190000',
      asset_class: 'us_option',
      side: 'sell',
      qty: 2,
      filled_qty: 2,
      filled_avg_price: 3.45, // sold $0.05 lower than $3.50 arrival -> +$10 adverse (2 * 100 * 0.05)
      type: 'limit',
      time_in_force: 'day',
      limit_price: 3.4,
      stop_price: null,
      status: 'filled',
      submitted_at: new Date(baseMs + 7_000).toISOString(),
      filled_at: new Date(baseMs + 10_000).toISOString(),
    },
  ];

  const report = evaluateImplementationShortfall({
    proposals,
    paperOrders: orders,
    nowMs: baseMs + 20_000,
  });

  assert.equal(report.status, 'OK');
  assert.equal(report.stockSummary.matchedFilledCount, 1);
  assert.equal(report.stockSummary.meanShortfallBps, 10);
  assert.equal(report.stockSummary.totalShortfallUsd, 10);
  assert.equal(report.stockSummary.fillRatePct, 100);

  assert.equal(report.optionSummary.matchedFilledCount, 1);
  assert.equal(report.optionSummary.totalShortfallUsd, 10);
  assert.equal(report.optionSummary.fillRatePct, 100);
  assert.equal(report.rows[1].matchMethod, 'SYMBOL_TIME_WINDOW');
});

test('evaluateImplementationShortfall reports NO_PAPER_FILL_EVIDENCE without fabricating fills', () => {
  const baseMs = Date.parse('2026-06-01T14:30:00.000Z');
  const report = evaluateImplementationShortfall({
    proposals: [
      {
        decisionId: 'dec-missing',
        botId: 'STOCK_BOT',
        assetClass: 'STOCK',
        symbol: 'MSFT',
        action: 'BUY',
        intendedQty: 10,
        arrivalPrice: 410,
        createdAtMs: baseMs,
      },
    ],
    paperOrders: [],
    nowMs: baseMs + 10_000,
  });

  assert.equal(report.status, 'NO_PAPER_FILL_EVIDENCE');
  assert.equal(report.stockSummary.unfilledCount, 1);
  assert.equal(report.rows[0].fillPrice, null);
  assert.equal(report.rows[0].paperOrderStatus, 'NO_PAPER_ORDER');
});
