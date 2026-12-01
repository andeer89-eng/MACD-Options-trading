import { createShadowInputManifest } from './shadowInputManifest.ts';
import { buildShadowBrokerSnapshot, buildShadowReplayInputs } from './shadowReplaySnapshot.ts';
import {
  selectAlpacaEquityCandidates,
  type AlpacaOverviewDTO,
} from '../../src/utils/alpacaJournalSync.ts';
import { evaluateStockCandidatePointInTime } from '../../src/utils/stockCandidateEvaluation.ts';
import { DEFAULT_SETTINGS, clampSettingsBounds } from '../../src/utils/masterPlanCore.ts';
import { evaluatePortfolioRisk } from '../../src/utils/portfolioRiskEngine.ts';
import { SP500_UNIVERSE } from '../../src/data/sp500Universe.ts';

const DEFAULT_SYMBOLS = ['AAPL', 'NVDA', 'MSFT', 'AMZN', 'GOOGL', 'META', 'TSLA', 'JPM', 'LLY', 'XOM', 'SPY', 'AMD', 'AVGO'];

export interface ShadowConfluenceProfileSummary {
  symbol: string;
  direction: 'BULLISH' | 'BEARISH';
  overallScore: number | null;
  overallGrade: string | null;
  confidenceTier: string | null;
  ml4tScore: number | null;
  ml4tAlignedCount: number | null;
  ml4tTotalEvaluated: number | null;
  ml4tEdgeDeltaPts: number | null;
  evaluatedBarDate: string | null;
  activeSetupCount: number;
}

export function evaluateShadowStockSymbol(params: {
  symbol: string;
  sector: string;
  candles: any[];
  fetchedAtMs: number;
}) {
  const evaluated = evaluateStockCandidatePointInTime({
    symbol: params.symbol,
    sector: params.sector,
    candles: params.candles,
    fetchedAtMs: params.fetchedAtMs,
  });
  return {
    marketItem: evaluated.marketItem,
    confluenceProfile: evaluated.confluenceProfile as ShadowConfluenceProfileSummary,
    evaluation: evaluated,
  };
}

export function sortShadowMarketItems<T extends { symbol: string; confluenceScore?: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const scoreDelta = (b.confluenceScore ?? 0) - (a.confluenceScore ?? 0);
    if (scoreDelta !== 0) return scoreDelta;
    return a.symbol.localeCompare(b.symbol);
  });
}

export interface StockBotShadowDependencies {
  getOverview: () => Promise<any>;
  fetchCandles: (symbol: string) => Promise<any[]>;
  getMarketHealth: () => Promise<any>;
  now?: () => number;
}

export interface StockBotShadowPortfolio {
  maxOpenPositions?: number;
  riskPerTradePercent?: number;
  activeMemory?: Record<string, unknown> | null;
  queuedCandidates?: Array<Record<string, unknown>>;
  symbols?: string[];
  masterPlanSettings?: Record<string, unknown>;
}

export function selectClosedValidDailyCandles(input: unknown, nowMs: number): any[] {
  if (!Array.isArray(input)) return [];
  const oneDayMs = 24 * 60 * 60 * 1000;
  const closed = input.filter((candle) => {
    const timestamp = Number(candle?.timestamp);
    return Number.isFinite(timestamp) && timestamp > 0 && timestamp + oneDayMs <= nowMs;
  });
  let previousTimestamp = -Infinity;
  for (const candle of closed) {
    const timestamp = Number(candle.timestamp);
    const open = Number(candle.open);
    const high = Number(candle.high);
    const low = Number(candle.low);
    const close = Number(candle.close);
    const volume = Number(candle.volume);
    if (timestamp <= previousTimestamp ||
        ![open, high, low, close, volume].every(Number.isFinite) ||
        open <= 0 || high <= 0 || low <= 0 || close <= 0 || volume < 0 ||
        high < Math.max(open, close, low) || low > Math.min(open, close, high)) {
      return [];
    }
    previousTimestamp = timestamp;
  }
  return closed;
}

function normalizeSymbols(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : DEFAULT_SYMBOLS;
  const symbols = [...new Set(raw.map((value) => String(value || '').trim().toUpperCase())
    .filter((symbol) => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(symbol)))];
  return symbols.slice(0, 50);
}

export function createStockBotShadowStrategy(deps: StockBotShadowDependencies) {
  const now = deps.now ?? Date.now;

  async function evaluate(
    portfolio: StockBotShadowPortfolio,
    options: { signal?: AbortSignal } = {},
  ) {
    const startedAt = now();
    const throwIfAborted = () => {
      if (options.signal?.aborted) throw new Error('STOCK shadow cycle aborted.');
    };
    throwIfAborted();
    const [overview, marketHealth] = await Promise.all([
      deps.getOverview(),
      deps.getMarketHealth().catch(() => null),
    ]);
    if (!overview?.configured || !overview?.account) {
      return {
        mode: 'SHADOW' as const,
        status: 'BLOCKED' as const,
        reason: 'ALPACA_PAPER_UNAVAILABLE',
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date(now()).toISOString(),
      };
    }
    if (overview.orderHistoryComplete === false || overview.portfolioHistoryComplete === false) {
      return {
        mode: 'SHADOW' as const,
        status: 'BLOCKED' as const,
        reason: 'INCOMPLETE_BROKER_SNAPSHOT',
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date(now()).toISOString(),
      };
    }

    const symbols = normalizeSymbols(portfolio.symbols);
    const scanErrors: Array<{ symbol: string; error: string }> = [];
    const symbolResults = new Map<string, Record<string, unknown>>();
    const evaluatedSymbols = (await Promise.all(symbols.map(async (symbol) => {
      let candleAsOfMs: number | undefined;
      let rawCandles: any[] | undefined;
      let candles: any[] = [];
      try {
        throwIfAborted();
        rawCandles = await deps.fetchCandles(symbol);
        throwIfAborted();
        candleAsOfMs = now();
        candles = selectClosedValidDailyCandles(rawCandles, candleAsOfMs);
        if (candles.length < 30) {
          const error = 'INSUFFICIENT_CANDLES';
          scanErrors.push({ symbol, error });
          symbolResults.set(symbol, { symbol, status: 'ERROR', error, candleAsOfMs, rawCandles, candleCount: candles.length });
          return null;
        }
        const fetchedAtMs = now();
        const universeItem = SP500_UNIVERSE.find((item) => item.symbol === symbol);
        const sector = universeItem?.sector || 'ETFs & Index';
        const evaluatedSymbol = evaluateShadowStockSymbol({
          symbol,
          sector,
          candles,
          fetchedAtMs,
        });
        symbolResults.set(symbol, {
          symbol,
          status: 'EVALUATED',
          sector,
          candleCount: candles.length,
          firstTimestamp: Number(candles[0].timestamp),
          lastTimestamp: Number(candles[candles.length - 1].timestamp),
          candleAsOfMs,
          fetchedAtMs,
          rawCandles,
        });
        return evaluatedSymbol;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message.slice(0, 240) : 'MARKET_DATA_ERROR';
        scanErrors.push({ symbol, error: errorMessage });
        symbolResults.set(symbol, {
          symbol,
          status: 'ERROR',
          error: errorMessage,
          ...(rawCandles !== undefined ? { rawCandles } : {}),
          ...(candleAsOfMs !== undefined ? { candleAsOfMs } : {}),
        });
        return null;
      }
    }))).filter((item): item is NonNullable<typeof item> => item !== null);

    const marketItems = sortShadowMarketItems(evaluatedSymbols.map((entry) => entry.marketItem));
    const confluenceProfiles = [...evaluatedSymbols]
      .map((entry) => entry.confluenceProfile)
      .sort((a, b) => (b.overallScore ?? 0) - (a.overallScore ?? 0) || a.symbol.localeCompare(b.symbol));

    throwIfAborted();
    const settings = clampSettingsBounds({
      ...DEFAULT_SETTINGS,
      ...(portfolio.masterPlanSettings || {}),
      simCapitalUsd: Number(overview.account.equity || DEFAULT_SETTINGS.simCapitalUsd),
      maxRiskPerTradePct: Number(portfolio.riskPerTradePercent || DEFAULT_SETTINGS.maxRiskPerTradePct),
    });
    const maxOpenPositions = Math.max(1, Math.min(25, Math.floor(Number(portfolio.maxOpenPositions) || 5)));
    const riskNowMs = now();
    const risk = evaluatePortfolioRisk({
      account: overview.account,
      positions: overview.positions || [],
      openOrders: overview.orders || [],
      equityHistory: overview.portfolioHistory || [],
      fetchedAt: overview.fetchedAt,
      now: new Date(riskNowMs),
    });
    const candidateNowMs = now();
    const candidates = selectAlpacaEquityCandidates(
      overview as AlpacaOverviewDTO,
      marketItems,
      settings,
      maxOpenPositions,
      {
        nowMs: candidateNowMs,
        marketHealth,
        queuedCandidates: (portfolio.queuedCandidates || []) as any[],
        activeMemory: (portfolio.activeMemory || null) as any,
      },
    );

    const ordersToPlace = risk.allowNewEntries ? candidates.ordersToPlace : [];
    const globallyBlockedCandidates = risk.allowNewEntries ? [] : candidates.ordersToPlace.map((candidate) => ({
      symbol: candidate.symbol,
      sector: candidate.sector,
      setupType: candidate.setupType,
      signalTimestamp: candidate.signalTimestamp,
      signalDate: candidate.signalDate,
      signalPrice: candidate.signalPrice,
      stopLoss: candidate.stopLoss,
      atr14: candidate.atr14,
      reasons: risk.reasons.length > 0 ? risk.reasons : ['GLOBAL_PORTFOLIO_RISK_BLOCKED'],
    }));
    const skippedByRiskGates = [...candidates.skippedByRiskGates, ...globallyBlockedCandidates];
    const reversalRequests = risk.allowNewEntries ? candidates.reversalRequests : [];
    throwIfAborted();
    const completedAt = now();
    const capturedAt = new Date(completedAt).toISOString();
    const configInput = {
      symbols,
      maxOpenPositions,
      riskPerTradePercent: settings.maxRiskPerTradePct,
      masterPlanSettings: settings,
      queuedCandidates: portfolio.queuedCandidates || [],
      activeMemory: portfolio.activeMemory || null,
    };
    const brokerSnapshotInput = buildShadowBrokerSnapshot(overview, 'STOCK');
    const marketDataInput = {
      provider: 'YAHOO_FINANCE',
      symbols: symbols.map((symbol) => symbolResults.get(symbol)).filter((item) => item !== undefined),
      errors: [...scanErrors],
      evaluationTimes: { riskNowMs, candidateNowMs },
    };
    const inputManifest = createShadowInputManifest({
      assetClass: 'STOCK',
      strategyVersion: 'SERVER_STOCK_SHADOW_V3',
      capturedAt,
      config: configInput,
      brokerSnapshot: brokerSnapshotInput,
      marketData: marketDataInput,
      marketHealth,
    });
    const replayInputs = buildShadowReplayInputs({
      assetClass: 'STOCK',
      strategyVersion: 'SERVER_STOCK_SHADOW_V3',
      capturedAt,
      config: configInput,
      brokerSnapshot: brokerSnapshotInput,
      marketData: marketDataInput,
      marketHealth,
    });
    const configDigest = inputManifest.configDigest;

    return {
      mode: 'SHADOW' as const,
      status: 'EVALUATED' as const,
      assetClass: 'STOCK' as const,
      source: 'SERVER_STOCK_SHADOW_V3' as const,
      startedAt: new Date(startedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString(),
      durationMs: Math.max(0, completedAt - startedAt),
      configDigest,
      inputManifest,
      replayInputs,
      marketDataSource: 'YAHOO_FINANCE' as const,
      brokerSnapshotAt: String(overview.fetchedAt || ''),
      marketHealthAvailable: Boolean(marketHealth),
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
        confluenceProfiles,
      },
      decisions: {
        ordersToPlace,
        positionsToClose: candidates.positionsToClose,
        reversalRequests,
        skippedByRiskGates,
      },
      execution: {
        ordersSubmitted: 0,
        brokerSideEffects: false,
      },
    };
  }

  return { evaluate };
}
