import test from 'node:test';
import assert from 'node:assert/strict';
import { buildShadowBrokerSnapshot, buildShadowReplayInputs } from './shadowReplaySnapshot.ts';

test('shadow replay broker snapshot whitelists decision inputs and excludes account identifiers', () => {
  const snapshot = buildShadowBrokerSnapshot({
    configured: true,
    fetchedAt: '2026-11-28T12:00:00.000Z',
    account: {
      id: 'private-account-id',
      account_number: 'PA-SECRET',
      equity: 100_000,
      buying_power: 90_000,
      day_pnl_pct: -0.5,
      options_approved_level: 2,
    },
    equityPositions: [{ asset_id: 'asset-1', symbol: 'AAPL', qty: '10', current_price: '250', private_field: 'omit' }],
    optionPositions: [{ symbol: 'AAPL261218P00180000', qty: '-1', side: 'short' }],
    positions: [{ symbol: 'AAPL', qty: '10', market_value: '2500' }],
    orders: [{ id: 'order-1', client_order_id: 'intent-1', symbol: 'AAPL', status: 'new', secret: 'omit' }],
    portfolioHistory: [{ timestamp: 1, equity: 100_000, private: true }],
    orderHistoryComplete: true,
    portfolioHistoryComplete: true,
    fillHistoryComplete: true,
  }, 'OPTION');

  assert.equal((snapshot.account as any).equity, 100_000);
  assert.equal((snapshot.account as any).account_number, undefined);
  assert.equal((snapshot.account as any).id, undefined);
  assert.equal((snapshot.orders as any[])[0].secret, undefined);
  assert.equal((snapshot.equityPositions as any[])[0].private_field, undefined);
  assert.equal((snapshot.optionPositions as any[]).length, 1);
  assert.equal(snapshot.fillHistoryComplete, true);
});

test('shadow replay input envelope is versioned and rejects invalid metadata', () => {
  const inputs = buildShadowReplayInputs({
    assetClass: 'STOCK',
    strategyVersion: 'SERVER_STOCK_SHADOW_V1',
    capturedAt: '2026-11-28T12:00:00.000Z',
    config: { symbols: ['AAPL'] },
    brokerSnapshot: {},
    marketData: { symbols: [] },
    marketHealth: null,
  });
  assert.equal(inputs.schemaVersion, 1);
  assert.equal(inputs.assetClass, 'STOCK');
  assert.throws(() => buildShadowReplayInputs({
    assetClass: 'OPTION',
    strategyVersion: '',
    capturedAt: 'not-a-date',
    config: {},
    brokerSnapshot: {},
    marketData: {},
    marketHealth: null,
  }), /Invalid shadow replay input metadata/);
});
