import { createOptionBotShadowStrategy } from './optionBotShadowStrategy.ts';
import { createShadowInputManifest, digestShadowInput } from './shadowInputManifest.ts';

type ShadowRecord = {
  startedAt: string;
  resultDigest: string;
  result: Record<string, unknown>;
};

type ReplaySnapshot = {
  schemaVersion: 1;
  assetClass: 'OPTION';
  strategyVersion: 'SERVER_OPTION_SHADOW_V3';
  capturedAt: string;
  config: Record<string, any>;
  brokerSnapshot: Record<string, any>;
  marketData: Record<string, any>;
  marketHealth: any;
};

export async function replayOptionShadowRun(
  record: ShadowRecord,
  snapshot: ReplaySnapshot,
): Promise<{
  matched: boolean;
  expectedResultDigest: string;
  replayResultDigest: string;
  result: Record<string, unknown>;
}> {
  if (snapshot.schemaVersion !== 1 ||
      snapshot.assetClass !== 'OPTION' ||
      snapshot.strategyVersion !== 'SERVER_OPTION_SHADOW_V3' ||
      !Number.isFinite(Date.parse(record.startedAt)) ||
      !Number.isFinite(Date.parse(snapshot.capturedAt))) {
    throw new Error('Unsupported or invalid OPTION shadow replay snapshot.');
  }
  const storedManifest = record.result?.inputManifest as Record<string, unknown> | undefined;
  if (!storedManifest ||
      record.result.source !== snapshot.strategyVersion ||
      storedManifest.strategyVersion !== snapshot.strategyVersion ||
      storedManifest.configDigest !== digestShadowInput(snapshot.config) ||
      storedManifest.brokerSnapshotDigest !== digestShadowInput(snapshot.brokerSnapshot) ||
      storedManifest.marketDataDigest !== digestShadowInput(snapshot.marketData) ||
      storedManifest.marketHealthDigest !== digestShadowInput(snapshot.marketHealth) ||
      digestShadowInput(record.result) !== record.resultDigest) {
    throw new Error('OPTION replay snapshot or journal result failed integrity verification.');
  }
  const config = snapshot.config;
  const marketData = snapshot.marketData;
  const evaluationTimes = marketData.evaluationTimes || {};
  const underlyingInputs = Array.isArray(marketData.underlyingInputs) ? marketData.underlyingInputs : [];
  const contracts = Array.isArray(marketData.contracts) ? marketData.contracts : [];
  const snapshots = Array.isArray(marketData.snapshots) ? marketData.snapshots : [];
  const scanErrors = Array.isArray(marketData.errors) ? marketData.errors : [];
  const hasContracts = contracts.length > 0;
  const clockValues = [
    Date.parse(record.startedAt),
    Number(evaluationTimes.underlyingFetchedAtMs),
    Number(evaluationTimes.riskNowMs),
    Number(evaluationTimes.contractEvaluationNowMs),
    ...(!hasContracts ? [Number(evaluationTimes.snapshotFallbackNowMs)] : []),
    Number(evaluationTimes.decisionNowMs),
    Date.parse(snapshot.capturedAt),
  ];
  if (!clockValues.every(Number.isFinite)) {
    throw new Error('OPTION replay snapshot is missing deterministic evaluation timestamps.');
  }
  let clockIndex = 0;
  const now = () => {
    if (clockIndex >= clockValues.length) throw new Error('OPTION replay clock sequence was exhausted.');
    return clockValues[clockIndex++];
  };

  const strategy = createOptionBotShadowStrategy({
    getOverview: async () => snapshot.brokerSnapshot,
    getMarketHealth: async () => snapshot.marketHealth,
    getUnderlyingCandles: async (symbol) => {
      const input = underlyingInputs.find((item: any) => String(item.symbol).toUpperCase() === symbol.toUpperCase());
      if (!input) throw new Error('UNDERLYING_REPLAY_INPUT_MISSING');
      if (input.providerError) throw new Error(String(input.error || 'UNDERLYING_MARKET_DATA_ERROR'));
      return Array.isArray(input.rawCandles) ? input.rawCandles : [];
    },
    getOptionContracts: async ({ underlying }) => {
      const failed = scanErrors.find((item: any) => String(item.underlying).toUpperCase() === underlying.toUpperCase());
      if (failed) throw new Error(String(failed.error || 'OPTIONS_DATA_ERROR'));
      return contracts.filter((contract: any) =>
        String(contract.underlying_symbol || '').toUpperCase() === underlying.toUpperCase());
    },
    getOptionSnapshots: async () => ({
      feed: marketData.feed,
      fetchedAt: marketData.fetchedAt,
      snapshots,
    }),
    now,
  });

  const replay = await strategy.evaluate({
    symbols: Array.isArray(config.underlyings) ? config.underlyings : [],
    targetDelta: Number(config.targetDelta),
    activeMemory: config.activeMemory && typeof config.activeMemory === 'object'
      ? config.activeMemory
      : null,
    minDte: Number(config.minDte),
    maxOpenPositions: Number(config.maxOpenPositions),
    profitTakePercent: Number(config.profitTakePercent),
    tradingWarzStrictFilter: Boolean(config.tradingWarzStrictFilter),
  });
  if (!replay || replay.status !== 'EVALUATED' || !replay.inputManifest) {
    throw new Error('OPTION replay could not reproduce an evaluated shadow cycle.');
  }
  const { replayInputs: _replayInputs, ...replayResult } = replay as any;
  const replayResultDigest = digestShadowInput(replayResult);
  const expectedResultDigest = String(record.resultDigest || '');
  return {
    matched: /^[a-f0-9]{64}$/.test(expectedResultDigest) && replayResultDigest === expectedResultDigest,
    expectedResultDigest,
    replayResultDigest,
    result: replayResult,
  };
}

/**
 * Evaluate a browser-captured OPTION snapshot with the exact same deterministic
 * server evaluator used by historical replay. This path never reads the broker,
 * fetches market data, persists a run, or submits an order.
 */
export async function evaluateOptionShadowSnapshot(
  snapshot: ReplaySnapshot,
  startedAt: string,
): Promise<{
  inputDigest: string;
  resultDigest: string;
  result: Record<string, unknown>;
}> {
  if (!snapshot || typeof snapshot !== 'object' ||
      snapshot.schemaVersion !== 1 ||
      snapshot.assetClass !== 'OPTION' ||
      snapshot.strategyVersion !== 'SERVER_OPTION_SHADOW_V3' ||
      !Number.isFinite(Date.parse(startedAt)) ||
      !Number.isFinite(Date.parse(snapshot.capturedAt))) {
    throw new Error('Unsupported or invalid shared OPTION decision snapshot.');
  }
  const marketData = snapshot.marketData;
  if (!marketData || !Array.isArray(marketData.underlyingInputs) ||
      marketData.underlyingInputs.length < 1 || marketData.underlyingInputs.length > 12 ||
      !Array.isArray(marketData.contracts) || marketData.contracts.length > 1200 ||
      !Array.isArray(marketData.snapshots) || marketData.snapshots.length > 1200 ||
      !marketData.evaluationTimes || marketData.feed !== 'opra') {
    throw new Error('Shared OPTION decision snapshot is incomplete or exceeds supported limits.');
  }
  const evaluationTimes = marketData.evaluationTimes;
  const clockValues = [
    Date.parse(startedAt),
    Number(evaluationTimes.underlyingFetchedAtMs),
    Number(evaluationTimes.riskNowMs),
    Number(evaluationTimes.contractEvaluationNowMs),
    ...(marketData.contracts.length === 0 ? [Number(evaluationTimes.snapshotFallbackNowMs)] : []),
    Number(evaluationTimes.decisionNowMs),
    Date.parse(snapshot.capturedAt),
  ];
  if (!clockValues.every(Number.isFinite) ||
      clockValues.some((value, index) => index > 0 && value < clockValues[index - 1]) ||
      !Number.isFinite(Date.parse(String(marketData.fetchedAt || '')))) {
    throw new Error('Shared OPTION snapshot timestamps are missing or not chronologically ordered.');
  }
  const serialized = JSON.stringify(snapshot);
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > 2 * 1024 * 1024) {
    throw new Error('Shared OPTION decision snapshot exceeds the 2 MiB limit.');
  }
  const inputManifest = createShadowInputManifest({
    assetClass: 'OPTION',
    strategyVersion: snapshot.strategyVersion,
    capturedAt: snapshot.capturedAt,
    config: snapshot.config,
    brokerSnapshot: snapshot.brokerSnapshot,
    marketData: snapshot.marketData,
    marketHealth: snapshot.marketHealth,
  });
  const seedResult = { source: snapshot.strategyVersion, inputManifest };
  const replay = await replayOptionShadowRun({
    startedAt,
    result: seedResult,
    resultDigest: digestShadowInput(seedResult),
  }, snapshot);
  const execution = (replay.result as any)?.execution;
  if (!execution || execution.ordersSubmitted !== 0 || execution.brokerSideEffects !== false) {
    throw new Error('Shared OPTION snapshot evaluator violated the read-only execution contract.');
  }
  return {
    inputDigest: digestShadowInput(snapshot),
    resultDigest: replay.replayResultDigest,
    result: replay.result,
  };
}
