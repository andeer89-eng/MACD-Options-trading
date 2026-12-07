import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildManualClientOrderId,
  generateOrderNonce,
  parseManualOccContract,
  shouldRotateNonceAfterOrderAttempt,
  validateManualOrderTicket,
} from './manualOrderTicket.ts';

test('manual stock buy limit order validates notional, equity risk %, and client_order_id charset', () => {
  const res = validateManualOrderTicket({
    assetType: 'STOCK',
    symbol: ' aapl ',
    side: 'buy',
    qty: 5,
    orderType: 'limit',
    timeInForce: 'day',
    limitPrice: 185.5,
    accountEquity: 10_000,
    nonce: 'unit01',
  });
  assert.equal(res.ok, true);
  assert.equal(res.normalizedSymbol, 'AAPL');
  assert.equal(res.isOption, false);
  assert.equal(res.estimatedNotionalUsd, 927.5);
  assert.equal(res.equityRiskPct, 9.28);
  assert.deepEqual(res.payload, {
    symbol: 'AAPL',
    side: 'buy',
    qty: 5,
    type: 'limit',
    time_in_force: 'day',
    limit_price: 185.5,
    client_order_id: 'manual_buy_AAPL_unit01',
  });
  assert.ok(/^[A-Za-z0-9_-]{1,48}$/.test(buildManualClientOrderId('BRK.B', 'buy', '123')));
});

test('manual long call & put buy orders succeed while short calls remain blocked and fractional option qty is rejected', () => {
  const longCall = validateManualOrderTicket({
    assetType: 'OPTION',
    symbol: 'spy261218c00600000',
    side: 'buy',
    qty: 1,
    orderType: 'limit',
    timeInForce: 'day',
    limitPrice: 1.45,
    accountEquity: 10_125,
    nonce: 'call01',
  });
  assert.equal(longCall.ok, true);
  assert.equal(longCall.optionType, 'CALL');
  assert.equal(longCall.strikePrice, 600);
  assert.equal(longCall.estimatedNotionalUsd, 145);
  assert.equal(longCall.equityRiskPct, 1.43);

  const shortCall = validateManualOrderTicket({
    assetType: 'OPTION',
    symbol: 'SPY261218C00600000',
    side: 'sell',
    qty: 1,
    orderType: 'limit',
    timeInForce: 'day',
    limitPrice: 1.45,
  });
  assert.equal(shortCall.ok, false);
  assert.match(shortCall.error || '', /Short Call SELL orders are blocked/i);

  const shortPut = validateManualOrderTicket({
    assetType: 'OPTION',
    symbol: 'SPY261218P00500000',
    side: 'sell',
    qty: 1,
    orderType: 'limit',
    timeInForce: 'day',
    limitPrice: 2.0,
    accountEquity: 10_000,
  });
  assert.equal(shortPut.ok, true);
  assert.equal(shortPut.estimatedCollateralUsd, 50_000);

  const fractionalOpt = validateManualOrderTicket({
    assetType: 'OPTION',
    symbol: 'SPY261218P00500000',
    side: 'buy',
    qty: 1.5,
    orderType: 'market',
    timeInForce: 'day',
  });
  assert.equal(fractionalOpt.ok, false);
  assert.ok(parseManualOccContract('SPY261218P00500000')?.optionType === 'PUT');
});

test('manual order rejects GTC on options and missing limit/stop prices', () => {
  const gtcOpt = validateManualOrderTicket({
    assetType: 'OPTION',
    symbol: 'SPY261218C00600000',
    side: 'buy',
    qty: 1,
    orderType: 'market',
    timeInForce: 'gtc',
  });
  assert.equal(gtcOpt.ok, false);

  const missingLimit = validateManualOrderTicket({
    assetType: 'STOCK',
    symbol: 'NVDA',
    side: 'buy',
    qty: 2,
    orderType: 'limit',
    timeInForce: 'day',
  });
  assert.equal(missingLimit.ok, false);
});

test('shouldRotateNonceAfterOrderAttempt rotates on rejections and 409 conflicts, keeps nonce only on 5xx/network unknown', () => {
  assert.equal(shouldRotateNonceAfterOrderAttempt({ ok: true, status: 200 }), true);
  assert.equal(
    shouldRotateNonceAfterOrderAttempt({
      ok: false,
      status: 409,
      code: 'ORDER_INTENT_STATE_CONFLICT',
      error: 'Invalid order intent transition REJECTED -> CREATED.',
    }),
    true
  );
  assert.equal(shouldRotateNonceAfterOrderAttempt({ ok: false, status: 422, error: 'insufficient buying power' }), true);
  assert.equal(shouldRotateNonceAfterOrderAttempt({ ok: false, status: 403, error: 'Short sales disabled' }), true);
  assert.equal(shouldRotateNonceAfterOrderAttempt({ ok: false, status: 503, error: 'Ledger unavailable' }), false);
  assert.equal(shouldRotateNonceAfterOrderAttempt({ ok: false, status: 0, error: 'Network timeout' }), false);

  const n1 = generateOrderNonce();
  const n2 = generateOrderNonce();
  assert.ok(n1.length >= 6 && n2.length >= 6);
});

