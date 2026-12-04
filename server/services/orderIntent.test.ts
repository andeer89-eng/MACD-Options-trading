import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createOrderIntent,
  OrderIntentValidationError,
  canTransitionOrderIntent,
} from './orderIntent.ts';

test('order intent is deterministic, owner-scoped and records source/asset class', () => {
  const input = {
    ownerId: 'owner-1',
    source: 'OPTION_BOT' as const,
    order: {
      client_order_id: 'opt-entry-001',
      symbol: 'spy261218p00570000',
      side: 'sell',
      qty: 2,
      type: 'limit',
      limit_price: 2.1,
      time_in_force: 'day',
    },
    now: Date.parse('2026-11-28T12:00:00.000Z'),
  };
  const first = createOrderIntent(input);
  const second = createOrderIntent(input);
  assert.equal(first.intentId, second.intentId);
  assert.equal(first.assetClass, 'OPTION');
  assert.equal(first.source, 'OPTION_BOT');
  assert.equal(first.symbol, 'SPY261218P00570000');
  assert.equal(first.qty, 2);
  assert.equal(first.limitPrice, 2.1);
  assert.equal(first.orderClass, 'simple');
  assert.equal(first.takeProfitLimitPrice, null);
  assert.notEqual(first.intentId, createOrderIntent({ ...input, ownerId: 'owner-2' }).intentId);
});

test('order intent rejects bot/asset class mismatches and missing stable IDs', () => {
  assert.throws(() => createOrderIntent({
    ownerId: 'owner-1', source: 'STOCK_BOT',
    order: { client_order_id: 'bad-1', symbol: 'SPY261218P00570000', side: 'sell', qty: 1, type: 'limit', limit_price: 1 },
  }), OrderIntentValidationError);
  assert.throws(() => createOrderIntent({
    ownerId: 'owner-1', source: 'MANUAL',
    order: { symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' },
  }), OrderIntentValidationError);
});

test('order intent state machine permits forward/recovery transitions and blocks invalid transitions', () => {
  assert.equal(canTransitionOrderIntent('', 'CREATED'), true);
  assert.equal(canTransitionOrderIntent('CREATED', 'RISK_APPROVED'), true);
  assert.equal(canTransitionOrderIntent('RISK_APPROVED', 'SUBMISSION_PENDING'), true);
  assert.equal(canTransitionOrderIntent('SUBMISSION_PENDING', 'SUBMITTED'), true);
  assert.equal(canTransitionOrderIntent('UNKNOWN', 'RISK_APPROVED'), true);
  assert.equal(canTransitionOrderIntent('SUBMITTED', 'FILLED'), true);
  assert.equal(canTransitionOrderIntent('FILLED', 'SUBMITTED'), false);
  assert.equal(canTransitionOrderIntent('REJECTED', 'RISK_APPROVED'), false);
  assert.equal(canTransitionOrderIntent('NONE', 'SUBMITTED'), true);
  assert.equal(canTransitionOrderIntent('NONE', 'RISK_APPROVED'), false);
});

test('order intent enforces the Alpaca 48-character client order ID boundary without truncation', () => {
  const maxLengthId = 'a'.repeat(48);
  const intent = createOrderIntent({
    ownerId: 'owner-1',
    source: 'MANUAL',
    order: { client_order_id: maxLengthId, symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' },
  });
  assert.equal(intent.clientOrderId, maxLengthId);

  for (const invalidId of ['a'.repeat(49), 'bad id', 'bad/id', '']) {
    assert.throws(() => createOrderIntent({
      ownerId: 'owner-1',
      source: 'MANUAL',
      order: { client_order_id: invalidId, symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' },
    }), OrderIntentValidationError);
  }
});

test('order intent captures bracket exits as part of the immutable payload', () => {
  const intent = createOrderIntent({
    ownerId: 'owner-1',
    source: 'MANUAL',
    order: {
      client_order_id: 'bracket-001',
      symbol: 'AAPL',
      side: 'buy',
      qty: 2,
      type: 'market',
      order_class: 'bracket',
      take_profit: { limit_price: 210 },
      stop_loss: { stop_price: 190, limit_price: 189.5 },
    },
  });
  assert.equal(intent.orderClass, 'bracket');
  assert.equal(intent.takeProfitLimitPrice, 210);
  assert.equal(intent.stopLossStopPrice, 190);
  assert.equal(intent.stopLossLimitPrice, 189.5);
});

test('order intent captures 2-leg mleg option credit spreads with negative net-credit limit price', () => {
  const intent = createOrderIntent({
    ownerId: 'owner-1',
    source: 'OPTION_BOT',
    order: {
      client_order_id: 'trullas-spr-001',
      order_class: 'mleg',
      qty: 1,
      type: 'limit',
      time_in_force: 'day',
      limit_price: -1.15,
      legs: [
        { symbol: 'spy261218p00560000', side: 'sell', ratio_qty: 1, position_intent: 'sell_to_open' },
        { symbol: 'spy261218p00555000', side: 'buy', ratio_qty: 1, position_intent: 'buy_to_open' },
      ],
    },
  });
  assert.equal(intent.orderClass, 'mleg');
  assert.equal(intent.assetClass, 'OPTION');
  assert.equal(intent.symbol, 'SPY261218P00560000');
  assert.equal(intent.side, 'sell');
  assert.equal(intent.limitPrice, -1.15);
  assert.equal(intent.legs?.length, 2);
});
