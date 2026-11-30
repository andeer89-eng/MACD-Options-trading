import { selectAlpacaEquityCandidates, type AlpacaOverviewDTO } from '../../src/utils/alpacaJournalSync.ts';
import { calculateIndicators, detectDivergences, filterActiveDivergences, getLatestVolatilityMetrics } from '../../src/utils/trullasStrategy.ts';
import { DEFAULT_SETTINGS, clampSettingsBounds } from '../../src/utils/masterPlanCore.ts';
import { evaluatePortfolioRisk } from '../../src/utils/portfolioRiskEngine.ts';
import { buildShadowBrokerSnapshot } from './shadowReplaySnapshot.ts';
import { digestShadowInput, createShadowInputManifest } from './shadowInputManifest.ts';
import {
  evaluateShadowStockSymbol,
  selectClosedValidDailyCandles,
  sortShadowMarketItems,
  type ShadowConfluenceProfileSummary,
} from './stockBotShadowStrategy.ts';

type StockShadowRecord = {
  startedAt: string;
  resultDigest: string;
  result: Record<string, unknown>;
};

type StockReplaySnapshot = {
  schemaVersion: 1;
  assetClass: 'STOCK';
  strategyVersion: 'SERVER_STOCK_SHADOW_V2' | 'SERVER_STOCK_SHADOW_V3';
  capturedAt: string;
  config: Record<string, any>;
  brokerSnapshot: Record<string, any>;
  marketData: Record<string, any>;
  marketHealth: any;
};

export async function replayStockShadowRun(
  record: StockShadowRecord,
  snapshot: StockReplaySnapshot,
): Promise<{
  matched: boolean;
  expectedResultDigest: string;
  replayResultDigest: string;
  result: Record<string, unknown>;
}> {
  if (snapshot.schemaVersion !== 1 ||
      snapshot.assetClass !== 'STOCK' ||
      !['SERVER_STOCK_SHADOW_V2', 'SERVER_STOCK_SHADOW_V3'].includes(snapshot.strategyVersion) ||
      !Number.isFinite(Date.parse(record.startedAt)) ||
      !Number.isFinite(Date.parse(snapshot.capturedAt))) {
    throw new Error('Unsupported or invalid STOCK shadow replay snapshot.');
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
    throw new Error('STOCK replay snapshot or journal result failed integrity verification.');
  }

  const config = snapshot.config;
  const broker = snapshot.brokerSnapshot;
  const marketData = snapshot.marketData;
  const symbols = Array.isArray(config.symbols) ? config.symbols.map((symbol: unknown) => String(symbol)) : [];
  const symbolResults = Array.isArray(marketData.symbols) ? marketData.symbols : [];
  const scanErrors = Array.isArray(marketData.errors) ? marketData.errors : [];
  const evaluationTimes = marketData.evaluationTimes || {};
  const riskNowMs = Number(evaluationTimes.riskNowMs);
  const candidateNowMs = Number(evaluationTimes.candidateNowMs);
  if (!Number.isFinite(riskNowMs) || !Number.isFinite(candidateNowMs) ||
      symbolResults.length !== symbols.length ||
      symbolResults.some((item: any, index: number) => String(item.symbol) !== symbols[index])) {
    throw new Error('STOCK replay snapshot is missing ordered symbol outcomes or evaluation timestamps.');
  }

  const errorBySymbol = new Map<string, string>();
  for (const error of scanErrors) {
    if (!error || typeof error.symbol !== 'string' || typeof error.error !== 'string' || errorBySymbol.has(error.symbol)) {
      throw new Error('STOCK replay snapshot contains invalid or duplicate scan errors.');
    }
    errorBySymbol.set(error.symbol, error.error);
  }

  const recordScan = record.result?.scan as Record<string, unknown> | undefined;
  const includeConfluenceProfiles = Array.isArray(recordScan?.confluenceProfiles);

  const marketItems: Array<{
    symbol: string;
    sector: string;
    currentPrice: number;
    atr: number;
    atrPercent: number;
    setups: any[];
    fetchedAtMs: number;
    confluenceScore?: number;
  }> = [];
  const confluenceProfiles: ShadowConfluenceProfileSummary[] = [];

  for (const item of symbolResults as any[]) {
    if (item.status === 'ERROR') {
      if (!errorBySymbol.has(item.symbol) || errorBySymbol.get(item.symbol) !== item.error) {
        throw new Error('STOCK replay symbol error does not match the recorded scan error.');
      }
      if (snapshot.strategyVersion === 'SERVER_STOCK_SHADOW_V3' && item.rawCandles !== undefined) {
        if (!Array.isArray(item.rawCandles) || !Number.isFinite(Number(item.candleAsOfMs))) {
          throw new Error('STOCK replay error outcome is missing raw candles or its validation timestamp.');
        }
        let reproducedError = 'UNKNOWN_MARKET_DATA_ERROR';
        try {
          const rejectedCandles = selectClosedValidDailyCandles(item.rawCandles, Number(item.candleAsOfMs));
          if (rejectedCandles.length < 30) {
            reproducedError = 'INSUFFICIENT_CANDLES';
          } else {
            const indicators = calculateIndicators(rejectedCandles);
            const setups = detectDivergences(String(item.symbol), '1d', indicators);
            filterActiveDivergences(setups, rejectedCandles);
            getLatestVolatilityMetrics(rejectedCandles, 14);
            throw new Error('Recorded STOCK error cannot be reproduced from its raw candle input.');
          }
        } catch (error) {
          reproducedError = error instanceof Error ? error.message.slice(0, 240) : 'MARKET_DATA_ERROR';
        }
        if (reproducedError !== item.error) {
          throw new Error('STOCK replay raw candle error does not reproduce its recorded outcome.');
        }
      } else if (snapshot.strategyVersion === 'SERVER_STOCK_SHADOW_V3' && item.candleAsOfMs !== undefined) {
        throw new Error('STOCK replay provider error has inconsistent candle metadata.');
      }
      continue;
    }
    if (item.status !== 'EVALUATED' ||
        !Number.isFinite(Number(item.candleAsOfMs)) ||
        !Number.isFinite(Number(item.fetchedAtMs))) {
      throw new Error('STOCK replay symbol outcome is invalid.');
    }
    const candleInput = snapshot.strategyVersion === 'SERVER_STOCK_SHADOW_V3' ? item.rawCandles : item.candles;
    if (!Array.isArray(candleInput)) {
      throw new Error('STOCK replay symbol outcome is missing its recorded candle input.');
    }
    const candles = selectClosedValidDailyCandles(candleInput, Number(item.candleAsOfMs));
    if (candles.length < 30 ||
        candles.length !== Number(item.candleCount) ||
        Number(candles[0].timestamp) !== Number(item.firstTimestamp) ||
        Number(candles[candles.length - 1].timestamp) !== Number(item.lastTimestamp)) {
      throw new Error('STOCK replay candle snapshot failed its validation metadata.');
    }

    if (includeConfluenceProfiles) {
      const evaluatedSymbol = evaluateShadowStockSymbol({
        symbol: String(item.symbol),
        sector: String(item.sector || 'ETFs & Index'),
        candles,
        fetchedAtMs: Number(item.fetchedAtMs),
      });
      marketItems.push(evaluatedSymbol.marketItem);
      confluenceProfiles.push(evaluatedSymbol.confluenceProfile);
    } else {
      const indicators = calculateIndicators(candles);
      const setups = filterActiveDivergences(
        detectDivergences(String(item.symbol), '1d', indicators),
        candles,
      );
      const volatility = getLatestVolatilityMetrics(candles, 14);
      marketItems.push({
        symbol: String(item.symbol),
        sector: String(item.sector || 'ETFs & Index'),
        currentPrice: Number(candles[candles.length - 1].close),
        atr: volatility.atr,
        atrPercent: volatility.atrPercent,
        setups,
        fetchedAtMs: Number(item.fetchedAtMs),
      });
    }
  }
  if (errorBySymbol.size !== symbolResults.filter((item: any) => item.status === 'ERROR').length) {
    throw new Error('STOCK replay scan error set is incomplete.');
  }

  const orderedMarketItems = includeConfluenceProfiles ? sortShadowMarketItems(marketItems) : marketItems;
  const orderedConfluenceProfiles = includeConfluenceProfiles
    ? [...confluenceProfiles].sort((a, b) => (b.overallScore ?? 0) - (a.overallScore ?? 0) || a.symbol.localeCompare(b.symbol))
    : undefined;

  const settings = clampSettingsBounds({
    ...DEFAULT_SETTINGS,
    ...(config.masterPlanSettings || {}),
    simCapitalUsd: Number(broker.account?.equity || DEFAULT_SETTINGS.simCapitalUsd),
    maxRiskPerTradePct: Number(config.riskPerTradePercent || DEFAULT_SETTINGS.maxRiskPerTradePct),
  });
  const maxOpenPositions = Math.max(1, Math.min(25, Math.floor(Number(config.maxOpenPositions) || 5)));
  const risk = evaluatePortfolioRisk({
    account: broker.account,
    positions: broker.positions || [],
    openOrders: broker.orders || [],
    equityHistory: broker.portfolioHistory || [],
    fetchedAt: broker.fetchedAt,
    now: new Date(riskNowMs),
  });
  const candidates = selectAlpacaEquityCandidates(
    broker as AlpacaOverviewDTO,
    orderedMarketItems,
    settings,
    maxOpenPositions,
    {
      nowMs: candidateNowMs,
      marketHealth: snapshot.marketHealth,
      queuedCandidates: (config.queuedCandidates || []) as any[],
      activeMemory: (config.activeMemory || null) as any,
    },
  );
  const ordersToPlace = risk.allowNewEntries ? candidates.ordersToPlace : [];
  const reversalRequests = risk.allowNewEntries ? candidates.reversalRequests : [];
  const startedAtMs = Date.parse(record.startedAt);
  const completedAtMs = Date.parse(snapshot.capturedAt);
  const inputManifest = createShadowInputManifest({
    assetClass: 'STOCK',
    strategyVersion: snapshot.strategyVersion,
    capturedAt: snapshot.capturedAt,
    config: snapshot.config,
    brokerSnapshot: buildShadowBrokerSnapshot(broker, 'STOCK'),
    marketData: snapshot.marketData,
    marketHealth: snapshot.marketHealth,
  });
  const result = {
    mode: 'SHADOW' as const,
    status: 'EVALUATED' as const,
    assetClass: 'STOCK' as const,
    source: snapshot.strategyVersion,
    startedAt: record.startedAt,
    completedAt: snapshot.capturedAt,
    durationMs: Math.max(0, completedAtMs - startedAtMs),
    configDigest: inputManifest.configDigest,
    inputManifest,
    marketDataSource: 'YAHOO_FINANCE' as const,
    brokerSnapshotAt: String(broker.fetchedAt || ''),
    marketHealthAvailable: Boolean(snapshot.marketHealth),
    risk: {
      status: risk.status,
      allowNewEntries: risk.allowNewEntries,
      reasons: risk.reasons,
      equity: risk.equity,
    },
    scan: {
      requestedSymbols: symbols.length,
      evaluatedSymbols: marketItems.length,
      errors: scanErrors,
      ...(orderedConfluenceProfiles ? { confluenceProfiles: orderedConfluenceProfiles } : {}),
    },
    decisions: {
      ordersToPlace,
      positionsToClose: candidates.positionsToClose,
      reversalRequests,
      skippedByRiskGates: candidates.skippedByRiskGates,
    },
    execution: {
      ordersSubmitted: 0,
      brokerSideEffects: false,
    },
  };
  const replayResultDigest = digestShadowInput(result);
  const expectedResultDigest = String(record.resultDigest || '');
  return {
    matched: /^[a-f0-9]{64}$/.test(expectedResultDigest) && replayResultDigest === expectedResultDigest,
    expectedResultDigest,
    replayResultDigest,
    result,
  };
}
