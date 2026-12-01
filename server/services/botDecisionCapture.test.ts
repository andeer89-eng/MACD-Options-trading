import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBotDecisionCaptureInputs } from './botDecisionCapture.ts';
import { createShadowInputManifest } from './shadowInputManifest.ts';

function manifest(assetClass: 'STOCK' | 'OPTION', strategyVersion: string) {
  return createShadowInputManifest({
    assetClass, strategyVersion, capturedAt: '2026-11-29T10:00:00.000Z',
    config: { maxOpenPositions: 4 },
    brokerSnapshot: { mode: 'PAPER', fetchedAt: '2026-11-29T09:59:59.000Z' },
    marketData: { provider: assetClass === 'STOCK' ? 'YAHOO_FINANCE' : 'ALPACA_OPTIONS', asOf: '2026-11-29T10:00:00.000Z' },
    marketHealth: { status: 'OK' },
  });
}

function stockShadowResult() {
  return {
    status: 'EVALUATED', assetClass: 'STOCK', source: 'SERVER_STOCK_SHADOW_V3',
    completedAt: '2026-11-29T10:00:00.000Z',
    inputManifest: manifest('STOCK', 'SERVER_STOCK_SHADOW_V3'),
    risk: { status: 'OK', allowNewEntries: true, equity: 100_000, reasons: [] },
    decisions: {
      ordersToPlace: [{
        symbol: 'AAPL', side: 'buy', qty: 3, type: 'market', qualityScore: 92,
        signalTimestamp: Date.parse('2026-11-28T21:00:00.000Z'),
        signalDate: '2026-11-28', signalPrice: 100, stopLoss: 98, atr14: 2,
      }],
      skippedByRiskGates: [{
        symbol: 'MSFT',
        signalTimestamp: Date.parse('2026-11-28T21:00:00.000Z'),
        signalDate: '2026-11-28', signalPrice: 100, stopLoss: 98, atr14: 2,
        reasons: ['SINGLE_TRADE_RISK', 'MAX_GROSS_EXPOSURE'],
      }],
      positionsToClose: [{ symbol: 'TSLA', reason: 'STOP_LOSS' }],
    },
    execution: { ordersSubmitted: 0, brokerSideEffects: false },
  };
}

function optionShadowResult() {
  return {
    status: 'EVALUATED', assetClass: 'OPTION', source: 'SERVER_OPTION_SHADOW_V3',
    completedAt: '2026-11-29T10:00:00.000Z',
    inputManifest: manifest('OPTION', 'SERVER_OPTION_SHADOW_V3'),
    risk: { status: 'CAUTION', allowNewEntries: true, equity: 100_000, reasons: ['WEEKLY_NEAR_LIMIT'] },
    decisions: {
      candidateEntries: [{ underlying: 'AAPL', symbol: 'AAPL261218P00200000', strike: 200, observedDelta: 0.12, limitPrice: 2.4 }],
      skippedByRiskGates: [{ symbol: 'MSFT261218P00300000', gate: 'PROPOSED_PORTFOLIO_RISK', reason: 'Collateral cap would be exceeded.' }],
      skippedByStrategyFilters: [{ underlying: 'NVDA', gate: 'HEAVY_MTF_SELLING' }],
      positionsToClose: [{ underlying: 'AAPL', symbol: 'AAPL261218P00200000', reason: 'PROFIT_TARGET' }],
    },
    execution: { ordersSubmitted: 0, brokerSideEffects: false },
  };
}

test('captures actual STOCK entry and risk-rejected candidate provenance without recording exits', () => {
  const result = stockShadowResult();
  const first = buildBotDecisionCaptureInputs('STOCK', result, 'stock-run-1');
  const retry = buildBotDecisionCaptureInputs('STOCK', result, 'stock-run-1');
  assert.equal(first.length, 2);
  assert.deepEqual(first.map(row => row.decisionType).sort(), ['ENTRY_BLOCKED', 'ENTRY_PROPOSAL']);
  assert.equal(first[0].assetClass, 'STOCK');
  assert.ok(first.every(row => row.botId === 'STOCK_BOT'));
  assert.equal(first.find(row => row.symbol === 'AAPL')?.quantity, 3);
  assert.deepEqual(first.find(row => row.symbol === 'AAPL')?.outcomeContext, {
    schemaVersion: '1.0.0',
    assetClass: 'STOCK',
    signalTimestamp: Date.parse('2026-11-28T21:00:00.000Z'),
    signalDate: '2026-11-28',
    direction: 'long',
    entryReferencePrice: 100,
    stopPrice: 98,
    atr: 2,
    policyVersion: 'X1_fixed_v1',
  });
  assert.deepEqual(first.find(row => row.symbol === 'MSFT')?.outcomeContext, {
    schemaVersion: '1.0.0',
    assetClass: 'STOCK',
    signalTimestamp: Date.parse('2026-11-28T21:00:00.000Z'),
    signalDate: '2026-11-28',
    direction: 'long',
    entryReferencePrice: 100,
    stopPrice: 98,
    atr: 2,
    policyVersion: 'X1_fixed_v1',
  });
  assert.deepEqual(first.find(row => row.symbol === 'MSFT')?.reasonCodes,
    ['SINGLE_TRADE_RISK', 'MAX_GROSS_EXPOSURE']);
  assert.deepEqual(first.map(row => row.decisionId), retry.map(row => row.decisionId));
  assert.equal(first[0].evidence.inputDigest.length, 64);
});

test('captures separate OPTION contract decisions and does not treat underlying-only filters or closes as option forecasts', () => {
  const result = optionShadowResult();
  const decisions = buildBotDecisionCaptureInputs('OPTION', result, 'option-run-1');
  assert.equal(decisions.length, 2);
  assert.ok(decisions.every(row => row.assetClass === 'OPTION' && row.botId === 'OPTION_BOT'));
  assert.ok(decisions.every(row => Boolean(row.contractId)));
  assert.equal(decisions.find(row => row.disposition === 'APPROVE')?.action, 'SELL');
  assert.equal(decisions.find(row => row.disposition === 'APPROVE')?.quantity, 1);
  assert.deepEqual(decisions.find(row => row.disposition === 'REJECT')?.reasonCodes,
    ['Collateral cap would be exceeded.']);
  assert.equal(decisions.some(row => row.symbol === 'NVDA'), false);
});

test('refuses browser or execution-capable cycles and incomplete shadow provenance', () => {
  const safe = stockShadowResult();
  assert.deepEqual(buildBotDecisionCaptureInputs('STOCK', { ...safe, execution: undefined }, 'run-1'), []);
  assert.deepEqual(buildBotDecisionCaptureInputs('STOCK', {
    ...safe, execution: { ordersSubmitted: 1, brokerSideEffects: true },
  }, 'run-2'), []);
  assert.deepEqual(buildBotDecisionCaptureInputs('OPTION', safe, 'run-3'), []);
  assert.deepEqual(buildBotDecisionCaptureInputs('STOCK', safe, '../unsafe-run-id'), []);
});
