import test from 'node:test';
import assert from 'node:assert/strict';
import type { BacktestResult } from './backtestEngine.ts';
import {
  canonicalizeBacktestManifestValue,
  createBacktestRunManifest,
  verifyBacktestRunManifest,
  type BacktestRunManifestInput,
  type BacktestDataProvenance,
} from './backtestRunManifest.ts';

const candleTimestamps = [
  Date.UTC(2026, 10, 25, 21, 0, 0),
  Date.UTC(2026, 10, 26, 21, 0, 0),
  Date.UTC(2026, 10, 27, 21, 0, 0),
];

const provenance: BacktestDataProvenance = {
  provider: 'ALPACA',
  snapshotId: 'snapshot-spy-2026-11-27',
  retrievedAt: '2026-11-27T21:05:00.000Z',
  lastBarAt: new Date(candleTimestamps[2]).toISOString(),
  isComplete: true,
  isStale: false,
  adjustmentMode: 'RAW',
};

function createBacktestResult(): BacktestResult {
  const candles = candleTimestamps.map((timestamp, index) => {
    const close = 100 + index;
    return {
      timestamp,
      dateStr: new Date(timestamp).toISOString().slice(0, 10),
      open: close - 0.25,
      high: close + 1,
      low: close - 1,
      close,
      volume: 1_000_000 + index,
    };
  });
  const result = {
    symbol: 'SPY',
    timeframe: '1d',
    range: '3mo',
    config: {
      symbol: 'SPY',
      timeframe: '1d',
      range: '3mo',
      initialBalance: 25_000,
      riskPerTradePct: 1,
      targetMode: 'tranches',
      minQualityScore: 55,
      strategyMode: 'ttm_squeeze_stack',
      costModel: {
        version: 1,
        entryCostBps: 5,
        exitCostBps: 5,
        commissionPerShare: 0,
        minimumCommissionPerOrder: 0,
      },
    },
    candleCount: candles.length,
    candles,
    startDate: candles[0].dateStr,
    endDate: candles[candles.length - 1].dateStr,
    trades: [
      {
        id: 'closed-1',
        tradeNumber: 1,
        symbol: 'SPY',
        setupType: 'TTM_SQUEEZE_LONG',
        direction: 'long',
        entryIndex: 1,
        entryTime: candleTimestamps[1],
        entryDateStr: candles[1].dateStr,
        entryPrice: 101,
        stopLoss: 99,
        tp1: 103,
        tp2: 105,
        exitIndex: 2,
        exitTime: candleTimestamps[2],
        exitDateStr: candles[2].dateStr,
        exitPrice: 104,
        status: 'win',
        exitReason: 'TP2_HIT',
        quantity: 10,
        grossPnl: 30,
        feeAndSlippageDollars: 1,
        feeDragPct: 0.099,
        netPnl: 29,
        returnPct: 2.87,
        realizedR: 1.45,
        barsHeld: 1,
        qualityScore: 80,
        rulesFired: ['TTM_SQUEEZE_LONG'],
      },
    ],
    metrics: {
      totalTrades: 1,
      netPnl: 29,
      winRate: 1,
      profitFactor: 0,
      maxDrawdown: 0,
    },
    grossTotalPnl: 30,
    totalFeeDragDollars: 1,
    ruleAttribution: [{ rule: 'TTM_SQUEEZE_LONG', occurrences: 1 }],
    equityCurvePoints: [],
    dailyStats: [],
    byDirection: [],
    byWeekday: [],
    byDuration: [],
    detectedSetups: [],
    edgeScore: { version: 1 },
  };
  return result as unknown as BacktestResult;
}

function createInput(overrides: Partial<BacktestRunManifestInput> = {}): BacktestRunManifestInput {
  return {
    result: createBacktestResult(),
    runId: 'backtest-run-spy-001',
    createdAt: '2026-11-29T12:00:00.000Z',
    strategyVersion: 'trullas-research-2.1.0',
    simulatorVersion: 'stock-simulator-1.0.0',
    marketUniverse: ['QQQ', 'SPY', 'AAPL'],
    dataProvenance: provenance,
    ...overrides,
  };
}

test('canonical manifest serialization sorts object keys but preserves array order', () => {
  assert.equal(
    canonicalizeBacktestManifestValue({ b: 2, a: 1 }),
    canonicalizeBacktestManifestValue({ a: 1, b: 2 }),
  );
  assert.notEqual(
    canonicalizeBacktestManifestValue([1, 2, 3]),
    canonicalizeBacktestManifestValue([3, 2, 1]),
  );
  assert.equal(canonicalizeBacktestManifestValue({ value: -0 }), '{"value":0}');
  assert.throws(() => canonicalizeBacktestManifestValue({ value: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalizeBacktestManifestValue([undefined]), /undefined/);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalizeBacktestManifestValue(cyclic), /cyclic/);
});

test('manifest creation is deterministic and all component hashes are valid SHA-256', async () => {
  const input = createInput();
  const first = await createBacktestRunManifest(input);
  const second = await createBacktestRunManifest(input);
  assert.deepEqual(first, second);

  assert.equal(first.schemaVersion, 1);
  assert.equal(first.symbol, 'SPY');
  assert.deepEqual(first.marketUniverse, ['AAPL', 'QQQ', 'SPY']);
  assert.equal(first.dataQualityEligible, true);
  assert.deepEqual(first.dataQualityReasons, []);
  assert.equal(first.strategy.mode, 'ttm_squeeze_stack');
  assert.equal(first.strategy.version, 'trullas-research-2.1.0');
  assert.equal(first.costModel.version, 1);
  for (const hash of [
    first.strategy.strategyHash,
    first.configurationHash,
    first.costModel.costModelHash,
    first.marketUniverseHash,
    first.datasetHash,
    first.metricsHash,
    first.tradeLedgerHash,
    first.resultDigest,
    first.manifestDigest,
  ]) {
    assert.match(hash, /^[a-f0-9]{64}$/);
  }

  assert.deepEqual(await verifyBacktestRunManifest(first), { valid: true, reason: 'VALID' });
});

test('data, cost settings and strategy settings change only the corresponding deterministic hashes', async () => {
  const base = await createBacktestRunManifest(createInput());

  const changedCandleResult = createBacktestResult();
  changedCandleResult.candles[1] = {
    ...changedCandleResult.candles[1],
    close: changedCandleResult.candles[1].close + 0.5,
    high: changedCandleResult.candles[1].high + 0.5,
  };
  const changedData = await createBacktestRunManifest(createInput({ result: changedCandleResult }));
  assert.notEqual(changedData.datasetHash, base.datasetHash);
  assert.notEqual(changedData.resultDigest, base.resultDigest);
  assert.equal(changedData.configurationHash, base.configurationHash);

  const changedCostResult = createBacktestResult();
  changedCostResult.config.costModel = {
    ...changedCostResult.config.costModel!,
    entryCostBps: 10,
  };
  const changedCosts = await createBacktestRunManifest(createInput({ result: changedCostResult }));
  assert.notEqual(changedCosts.costModel.costModelHash, base.costModel.costModelHash);
  assert.notEqual(changedCosts.configurationHash, base.configurationHash);
  assert.equal(changedCosts.strategy.strategyHash, base.strategy.strategyHash);

  const changedStrategyResult = createBacktestResult();
  changedStrategyResult.config.minQualityScore = 72;
  const changedStrategy = await createBacktestRunManifest(createInput({ result: changedStrategyResult }));
  assert.notEqual(changedStrategy.strategy.strategyHash, base.strategy.strategyHash);
});

test('manifest verification detects altered fields and unsupported schema versions', async () => {
  const manifest = await createBacktestRunManifest(createInput());
  const tampered = { ...manifest, datasetHash: 'f'.repeat(64) };
  assert.deepEqual(await verifyBacktestRunManifest(tampered), {
    valid: false,
    reason: 'DIGEST_MISMATCH',
  });
  assert.deepEqual(await verifyBacktestRunManifest({
    ...manifest,
    schemaVersion: 2,
  } as any), {
    valid: false,
    reason: 'UNSUPPORTED_SCHEMA',
  });
  assert.deepEqual(await verifyBacktestRunManifest({} as any), {
    valid: false,
    reason: 'UNSUPPORTED_SCHEMA',
  });
});

test('delayed/stale but complete Paper data remains eligible while the latency warning is preserved', async () => {
  const manifest = await createBacktestRunManifest(createInput({
    dataProvenance: {
      ...provenance,
      isStale: true,
    },
  }));
  assert.equal(manifest.dataQualityEligible, true);
  assert.deepEqual(manifest.dataQualityReasons, ['MARKET_DATA_SNAPSHOT_STALE']);
  assert.deepEqual(await verifyBacktestRunManifest(manifest), { valid: true, reason: 'VALID' });
});

test('incomplete history remains visible and blocks promotion eligibility', async () => {
  const manifest = await createBacktestRunManifest(createInput({
    dataProvenance: {
      ...provenance,
      isComplete: false,
      isStale: true,
    },
  }));
  assert.equal(manifest.dataQualityEligible, false);
  assert.deepEqual(manifest.dataQualityReasons, [
    'MARKET_DATA_HISTORY_INCOMPLETE',
    'MARKET_DATA_SNAPSHOT_STALE',
  ]);
  assert.deepEqual(await verifyBacktestRunManifest(manifest), { valid: true, reason: 'VALID' });
});

test('manifest rejects mismatched identity, final-bar provenance and invalid candle chronology', async () => {
  const wrongSymbol = createBacktestResult();
  wrongSymbol.config.symbol = 'QQQ';
  await assert.rejects(() => createBacktestRunManifest(createInput({ result: wrongSymbol })), /identity/);

  await assert.rejects(() => createBacktestRunManifest(createInput({
    dataProvenance: { ...provenance, lastBarAt: '2026-11-26T21:00:00.000Z' },
  })), /lastBarAt must match/);

  const outOfOrder = createBacktestResult();
  outOfOrder.candles[2] = { ...outOfOrder.candles[2], timestamp: outOfOrder.candles[1].timestamp };
  await assert.rejects(() => createBacktestRunManifest(createInput({ result: outOfOrder })), /strictly chronological/);
});

test('manifest rejects invalid universe, cost model and crypto-sensitive fields', async () => {
  await assert.rejects(() => createBacktestRunManifest(createInput({ marketUniverse: ['SPY', 'spy'] })), /duplicate/);
  await assert.rejects(() => createBacktestRunManifest(createInput({ marketUniverse: ['QQQ'] })), /must include/);

  const invalidCost = createBacktestResult();
  invalidCost.config.costModel = {
    ...invalidCost.config.costModel!,
    entryCostBps: Number.POSITIVE_INFINITY,
  };
  await assert.rejects(() => createBacktestRunManifest(createInput({ result: invalidCost })), /finite, versioned cost model/);

  await assert.rejects(() => createBacktestRunManifest(createInput({
    runId: '',
  })), /runId/);
  await assert.rejects(() => createBacktestRunManifest(createInput({
    createdAt: 'not-a-time',
  })), /createdAt/);
});
