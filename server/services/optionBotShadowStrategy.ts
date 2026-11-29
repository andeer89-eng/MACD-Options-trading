import { createShadowInputManifest, digestShadowInput } from './shadowInputManifest.ts';
import { buildShadowBrokerSnapshot, buildShadowReplayInputs } from './shadowReplaySnapshot.ts';
import { evaluatePortfolioRisk, evaluateShortPutOrderRisk } from '../../src/utils/portfolioRiskEngine.ts';
import { alpacaPositionsToOptionsPositions } from '../../src/utils/alpacaJournalSync.ts';
import { analyzeTradingWarzSetup, type CandleOHLC } from '../../src/utils/tradingWarzEngine.ts';
import { analyzeMarketStructuralContext } from '../../src/utils/marketStructuralContext.ts';
import type { Candle } from '../../src/utils/trullasStrategy.ts';
import { selectClosedValidDailyCandles } from './stockBotShadowStrategy.ts';
import { resolveOptionsProfitTakePolicy, resolveOptionsTargetDeltaPolicy } from '../../src/utils/optionsDeltaPolicy.ts';
import {
  validateShortPutEntryQuote,
} from './optionQuotePolicy.ts';
import type {
  AlpacaOptionContractItem,
  AlpacaOptionSnapshotItem,
  AlpacaOverviewResponse,
} from './alpaca.ts';

const DEFAULT_UNDERLYINGS = ['SPY', 'QQQ', 'IWM', 'AAPL', 'NVDA', 'MSFT'];

export interface OptionBotShadowPortfolio {
  targetDelta?: number;
  profitTakePercent?: number;
  minDte?: number;
  maxOpenPositions?: number;
  symbols?: string[];
  tradingWarzStrictFilter?: boolean;
  activeMemory?: {
    calibratedMaxDelta?: number;
    calibratedProfitTakePct?: number;
    learningIterations?: number;
    lastUpdated?: string;
  } | null;
}

export interface OptionBotShadowDependencies {
  getOverview: () => Promise<AlpacaOverviewResponse | any>;
  getUnderlyingCandles: (symbol: string) => Promise<Candle[]>;
  getOptionContracts: (params: {
    underlying: string;
    type: 'put';
    minDte: number;
    maxDte: number;
    maxStrike: number;
    limit: number;
  }) => Promise<AlpacaOptionContractItem[]>;
  getOptionSnapshots: (params: {
    symbols: string[];
    feed: 'opra';
  }) => Promise<{ feed: 'opra' | 'indicative'; fetchedAt: string; snapshots: AlpacaOptionSnapshotItem[] }>;
  getMarketHealth: () => Promise<any>;
  analyzeTradingWarzSetup?: typeof analyzeTradingWarzSetup;
  analyzeMarketStructuralContext?: typeof analyzeMarketStructuralContext;
  now?: () => number;
}

function normalizeUnderlyings(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : DEFAULT_UNDERLYINGS;
  return [...new Set(raw.map((value) => String(value || '').trim().toUpperCase())
    .filter((symbol) => /^[A-Z][A-Z0-9.\\-]{0,9}$/.test(symbol)))].slice(0, 12);
}

function daysToExpiry(expiration: string, nowMs: number): number {
  const expiry = Date.parse(`${expiration}T21:00:00.000Z`);
  if (!Number.isFinite(expiry)) return -1;
  return Math.floor((expiry - nowMs) / 86_400_000);
}

function quoteMidpoint(quote: AlpacaOptionSnapshotItem): number | null {
  if (quote.bidPrice === null || quote.askPrice === null) return null;
  const midpoint = (quote.bidPrice + quote.askPrice) / 2;
  return Number.isFinite(midpoint) && midpoint > 0 ? Number(midpoint.toFixed(2)) : null;
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 240) : 'OPTIONS_DATA_ERROR';
}

/**
 * Read-only OPTION shadow evaluator. It mirrors the supported short-put
 * candidate constraints, but intentionally has no order-submission dependency.
 */
export function createOptionBotShadowStrategy(deps: OptionBotShadowDependencies) {
  const now = deps.now ?? Date.now;
  const analyzeTradingWarz = deps.analyzeTradingWarzSetup ?? analyzeTradingWarzSetup;
  const analyzeStructuralContext = deps.analyzeMarketStructuralContext ?? analyzeMarketStructuralContext;

  async function evaluate(
    portfolio: OptionBotShadowPortfolio,
    options: { signal?: AbortSignal } = {},
  ) {
    const startedAt = now();
    const throwIfAborted = () => {
      if (options.signal?.aborted) throw new Error('OPTION shadow cycle aborted.');
    };
    throwIfAborted();

    const [overview, marketHealth] = await Promise.all([
      deps.getOverview(),
      deps.getMarketHealth().catch(() => null),
    ]);

    if (!overview?.configured || !overview?.account) {
      return {
        mode: 'SHADOW' as const,
        assetClass: 'OPTION' as const,
        status: 'BLOCKED' as const,
        reason: 'ALPACA_PAPER_UNAVAILABLE',
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date(now()).toISOString(),
        execution: { ordersSubmitted: 0, brokerSideEffects: false },
      };
    }

    if (overview.orderHistoryComplete !== true ||
        overview.portfolioHistoryComplete !== true ||
        overview.fillHistoryComplete !== true) {
      return {
        mode: 'SHADOW' as const,
        assetClass: 'OPTION' as const,
        status: 'BLOCKED' as const,
        reason: 'INCOMPLETE_BROKER_SNAPSHOT',
        brokerHistory: {
          ordersComplete: overview.orderHistoryComplete === true,
          portfolioComplete: overview.portfolioHistoryComplete === true,
          fillsComplete: overview.fillHistoryComplete === true,
        },
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date(now()).toISOString(),
        execution: { ordersSubmitted: 0, brokerSideEffects: false },
      };
    }

    const underlyings = normalizeUnderlyings(portfolio.symbols);
    const underlyingFetchResults = await Promise.all(underlyings.map(async (symbol) => {
      try {
        const candles = await deps.getUnderlyingCandles(symbol);
        return { symbol, candles };
      } catch (error) {
        return { symbol, error: safeError(error), candles: [] as Candle[] };
      }
    }));
    const underlyingFetchedAtMs = now();
    throwIfAborted();
    const underlyingInputs: Array<Record<string, unknown>> = [];
    const underlyingErrors: Array<{ symbol: string; error: string }> = [];
    const marketCandidates: Array<{
      symbol: string;
      currentPrice: number;
      fullCandles: Candle[];
      candles: CandleOHLC[];
    }> = [];
    for (const fetched of underlyingFetchResults) {
      const rawCandles = Array.isArray(fetched.candles) ? fetched.candles : [];
      const validClosedCandles = selectClosedValidDailyCandles(rawCandles, underlyingFetchedAtMs);
      const normalizedCandles: Candle[] = validClosedCandles.map((bar) => ({
        timestamp: Number(bar.timestamp),
        dateStr: String(bar.dateStr || new Date(Number(bar.timestamp)).toISOString().slice(0, 10)),
        open: Number(bar.open),
        high: Number(bar.high),
        low: Number(bar.low),
        close: Number(bar.close),
        volume: Number(bar.volume),
      }));
      const latestClose = Number(normalizedCandles[normalizedCandles.length - 1]?.close);
      let error = 'error' in fetched ? fetched.error : undefined;
      if (!error && rawCandles.length > 0 && validClosedCandles.length === 0) {
        error = 'NO_VALID_CLOSED_UNDERLYING_CANDLES';
      }
      if (!error && normalizedCandles.length < 15) error = 'INSUFFICIENT_CLOSED_UNDERLYING_CANDLES';
      if (!error && (!Number.isFinite(latestClose) || latestClose <= 0)) error = 'INVALID_UNDERLYING_PRICE';
      if (error) {
        underlyingErrors.push({ symbol: fetched.symbol, error });
        underlyingInputs.push({
          symbol: fetched.symbol,
          status: 'ERROR',
          error,
          providerError: Boolean('error' in fetched),
          rawCandles,
          candles: normalizedCandles,
        });
        continue;
      }
      underlyingInputs.push({
        symbol: fetched.symbol,
        status: 'READY',
        providerError: false,
        rawCandles,
        candles: normalizedCandles,
      });
      marketCandidates.push({
        symbol: fetched.symbol,
        currentPrice: latestClose,
        fullCandles: normalizedCandles,
        candles: normalizedCandles.map((bar) => ({
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
        })),
      });
    }

    const deltaPolicy = resolveOptionsTargetDeltaPolicy(
      portfolio.targetDelta,
      portfolio.activeMemory?.calibratedMaxDelta,
    );
    const targetDelta = deltaPolicy.effectiveTargetDelta;
    const profitTakePolicy = resolveOptionsProfitTakePolicy(
      portfolio.profitTakePercent,
      portfolio.activeMemory?.calibratedProfitTakePct,
    );
    const profitTakePercent = profitTakePolicy.effectiveProfitTakePercent;
    const minDte = Math.max(5, Math.min(60, Math.floor(Number(portfolio.minDte) || 5)));
    const maxOpenPositions = Math.max(1, Math.min(10, Math.floor(Number(portfolio.maxOpenPositions) || 2)));
    const positions = Array.isArray(overview.optionPositions) ? overview.optionPositions : [];
    const orders = Array.isArray(overview.orders) ? overview.orders : [];
    const riskNowMs = now();
    const currentOpenPositions = alpacaPositionsToOptionsPositions(
      positions,
      orders,
      profitTakePercent,
      riskNowMs,
    );
    const risk = evaluatePortfolioRisk({
      account: overview.account,
      positions: [...(overview.equityPositions || []), ...positions],
      openOrders: orders,
      equityHistory: overview.portfolioHistory || [],
      fetchedAt: overview.fetchedAt,
      now: new Date(riskNowMs),
    });

    const openUnderlyings = new Set(currentOpenPositions.map((position) => position.ticker).filter(Boolean));
    const pendingSymbols = new Set(orders
      .filter((order: any) => ['new', 'accepted', 'pending_new', 'partially_filled'].includes(String(order.status).toLowerCase()))
      .map((order: any) => String(order.symbol || '').toUpperCase()));
    const openSlots = Math.max(0, maxOpenPositions - currentOpenPositions.length);
    const workingOrderStatuses = new Set(['new', 'accepted', 'pending_new', 'partially_filled']);
    const positionsToClose = currentOpenPositions
      .filter((position) => position.unrealizedPnLPercent >= profitTakePercent || position.dteDaysRemaining <= 0)
      .map((position) => ({
        symbol: position.contract,
        underlying: position.ticker,
        closeSide: position.boughtSold === 'Sold' ? 'buy' : 'sell',
        quantity: position.contractsCount,
        cancelOrdersBeforeClose: true,
        reason: position.unrealizedPnLPercent >= profitTakePercent ? 'PROFIT_TARGET' : 'EXPIRATION',
        unrealizedPnLPercent: position.unrealizedPnLPercent,
        dteDaysRemaining: position.dteDaysRemaining,
        cancelOrderIds: orders
          .filter((order: any) => String(order.symbol || '').toUpperCase() === position.contract.toUpperCase() &&
            workingOrderStatuses.has(String(order.status || '').toLowerCase()))
          .map((order: any) => String(order.id || ''))
          .filter(Boolean),
      }));
    const optionsLevel = Number(overview.account.options_approved_level || 0);
    const crashHalted = Boolean(marketHealth?.current &&
      (marketHealth.current.safetyStatus === 'CRASH_DEFENSE' || !marketHealth.current.allowNewEntries));
    const entryBlockReasons: string[] = [];
    if (!risk.allowNewEntries) entryBlockReasons.push(...(risk.reasons || ['PORTFOLIO_RISK_BLOCK']));
    if (optionsLevel < 2) entryBlockReasons.push('OPTIONS_APPROVAL_LEVEL_BELOW_2');
    if (crashHalted) entryBlockReasons.push('MARKET_HEALTH_ENTRY_HALT');

    const scanErrors: Array<{ underlying: string; error: string }> = [];
    const skippedByStrategyFilters: Array<{ underlying: string; gate: string; reason: string; setupGrade?: string; pattern?: string }> = [];
    const candidateContextByUnderlying = new Map<string, Record<string, unknown>>();
    const marketCandidateBySymbol = new Map(marketCandidates.map((candidate) => [candidate.symbol, candidate]));
    const contractEvaluationNowMs = now();
    const contracts: AlpacaOptionContractItem[] = [];
    if (openSlots > 0 && entryBlockReasons.length === 0) {
      for (const underlying of underlyings) {
        throwIfAborted();
        if (openUnderlyings.has(underlying)) continue;
        const marketCandidate = marketCandidateBySymbol.get(underlying);
        if (!marketCandidate) continue;
        const tradingWarz = analyzeTradingWarz(marketCandidate.candles, marketCandidate.currentPrice);
        const structural = analyzeStructuralContext({
          symbol: underlying,
          dailyCandles: marketCandidate.fullCandles,
        });
        if (structural?.regime === 'IN_VOLUME_GAP') {
          skippedByStrategyFilters.push({
            underlying,
            gate: 'IN_VOLUME_GAP',
            reason: 'Price is inside a low-volume air pocket.',
            setupGrade: tradingWarz.setupGrade,
            pattern: tradingWarz.patternLabel,
          });
          continue;
        }
        if (structural && structural.mtfVolumeSentiment <= -6 && !structural.isChurnAbsorption) {
          skippedByStrategyFilters.push({
            underlying,
            gate: 'HEAVY_MTF_SELLING',
            reason: `MTF volume sentiment ${structural.mtfVolumeSentiment}/10 without absorption.`,
            setupGrade: tradingWarz.setupGrade,
            pattern: tradingWarz.patternLabel,
          });
          continue;
        }
        if (marketHealth?.current?.safetyStatus === 'CAUTIOUS' && tradingWarz.setupGrade !== 'A+') {
          skippedByStrategyFilters.push({
            underlying,
            gate: 'CAUTIOUS_REQUIRES_A_PLUS',
            reason: 'Market health is CAUTIOUS; only A+ TradingWarz setups are eligible.',
            setupGrade: tradingWarz.setupGrade,
            pattern: tradingWarz.patternLabel,
          });
          continue;
        }
        if (Boolean(portfolio.tradingWarzStrictFilter) &&
            tradingWarz.setupGrade !== 'A+' && tradingWarz.setupGrade !== 'A') {
          skippedByStrategyFilters.push({
            underlying,
            gate: 'TRADINGWARZ_STRICT_FILTER',
            reason: 'Strict filter requires an A or A+ TradingWarz setup.',
            setupGrade: tradingWarz.setupGrade,
            pattern: tradingWarz.patternLabel,
          });
          continue;
        }
        const anchoredMaxStrike =
          structural?.recommendedPutFloor && Number.isFinite(structural.recommendedPutFloor)
            ? Number(Math.min(tradingWarz.recommendedPutStrike, structural.recommendedPutFloor * 0.995).toFixed(2))
            : tradingWarz.recommendedPutStrike;
        if (!Number.isFinite(anchoredMaxStrike) || anchoredMaxStrike <= 0) {
          skippedByStrategyFilters.push({
            underlying,
            gate: 'INVALID_STRUCTURAL_STRIKE',
            reason: 'TradingWarz/structural context did not produce a valid maximum put strike.',
            setupGrade: tradingWarz.setupGrade,
            pattern: tradingWarz.patternLabel,
          });
          continue;
        }
        candidateContextByUnderlying.set(underlying, {
          pattern: tradingWarz.pattern,
          patternLabel: tradingWarz.patternLabel,
          setupGrade: tradingWarz.setupGrade,
          probabilityOfProfitPercent: tradingWarz.probabilityOfProfitPercent,
          recommendedPutStrike: tradingWarz.recommendedPutStrike,
          anchoredMaxStrike,
          structuralRegime: structural?.regime || null,
          recommendedPutFloor: structural?.recommendedPutFloor ?? null,
          mtfVolumeSentiment: structural?.mtfVolumeSentiment ?? null,
          isChurnAbsorption: structural?.isChurnAbsorption ?? false,
        });
        try {
          const found = await deps.getOptionContracts({
            underlying,
            type: 'put',
            minDte,
            maxDte: minDte + 14,
            maxStrike: anchoredMaxStrike,
            limit: 12,
          });
          contracts.push(...found.filter((contract) =>
            contract.tradable &&
            contract.type === 'put' &&
            contract.underlying_symbol.toUpperCase() === underlying &&
            !pendingSymbols.has(contract.symbol.toUpperCase()) &&
            Number(contract.strike_price) > 0 &&
            Number(contract.strike_price) <= anchoredMaxStrike &&
            daysToExpiry(contract.expiration_date, contractEvaluationNowMs) >= minDte
          ).sort((a, b) => b.strike_price - a.strike_price).slice(0, 12));
        } catch (error) {
          scanErrors.push({ underlying, error: safeError(error) });
        }
      }
    }

    throwIfAborted();
    const snapshotFallbackNowMs = contracts.length > 0 ? null : now();
    const snapshots = contracts.length > 0
      ? await deps.getOptionSnapshots({
          symbols: [...new Set(contracts.map((contract) => contract.symbol.toUpperCase()))].slice(0, 100),
          feed: 'opra',
        })
      : { feed: 'opra' as const, fetchedAt: new Date(snapshotFallbackNowMs as number).toISOString(), snapshots: [] };
    if (snapshots.feed !== 'opra') {
      return {
        mode: 'SHADOW' as const,
        assetClass: 'OPTION' as const,
        status: 'BLOCKED' as const,
        reason: 'OPRA_FEED_REQUIRED',
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date(now()).toISOString(),
        execution: { ordersSubmitted: 0, brokerSideEffects: false },
      };
    }

    const decisionNowMs = now();
    const bySymbol = new Map(snapshots.snapshots.map((snapshot) => [snapshot.symbol.toUpperCase(), snapshot]));
    const candidates = contracts
      .map((contract) => {
        const quote = bySymbol.get(contract.symbol.toUpperCase());
        const delta = quote?.delta === null || quote?.delta === undefined ? null : Math.abs(quote.delta);
        const limitPrice = quote ? quoteMidpoint(quote) : null;
        const quoteViolation = validateShortPutEntryQuote(quote, limitPrice);
        if (!quote || quoteViolation || delta === null ||
            delta < Math.max(0.08, targetDelta - 0.04) ||
            delta > Math.min(0.16, targetDelta + 0.04)) return null;
        return {
          underlying: contract.underlying_symbol,
          symbol: contract.symbol,
          tradingWarz: candidateContextByUnderlying.get(contract.underlying_symbol.toUpperCase()) || null,
          expiration: contract.expiration_date,
          dte: daysToExpiry(contract.expiration_date, decisionNowMs),
          strike: Number(contract.strike_price),
          targetDelta,
          observedDelta: Number(quote.delta),
          bid: quote.bidPrice,
          ask: quote.askPrice,
          spreadPercent: quote.spreadPercent,
          bidSize: quote.bidSize,
          askSize: quote.askSize,
          impliedVolatility: quote.impliedVolatility,
          limitPrice,
          quoteTimestamp: quote.quoteTimestamp,
          quoteAgeMs: quote.quoteAgeMs,
          quoteStatus: quote.quoteStatus,
        };
      })
      .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null)
      .sort((a, b) =>
        Math.abs(Math.abs(a.observedDelta) - targetDelta) - Math.abs(Math.abs(b.observedDelta) - targetDelta) ||
        (a.spreadPercent || 100) - (b.spreadPercent || 100)
      );

    const candidateEntries: Array<Record<string, unknown>> = [];
    const skippedByRiskGates: Array<{ symbol: string; gate: string; reason: string }> = [];
    const projectedOrders: any[] = [...orders];
    if (risk.allowNewEntries && optionsLevel >= 2 && !crashHalted && openSlots > 0) {
      for (const candidate of candidates) {
        if (candidateEntries.length >= openSlots) break;
        const proposedPortfolioRisk = evaluatePortfolioRisk({
          account: overview.account,
          positions: [...(overview.equityPositions || []), ...positions],
          openOrders: [
            ...projectedOrders,
            { symbol: candidate.symbol, asset_class: 'us_option', side: 'sell', qty: 1, status: 'new' },
          ],
          equityHistory: overview.portfolioHistory || [],
          fetchedAt: overview.fetchedAt,
          now: new Date(riskNowMs),
        });
        if (!proposedPortfolioRisk.allowNewEntries) {
          skippedByRiskGates.push({
            symbol: candidate.symbol,
            gate: 'PROPOSED_PORTFOLIO_RISK',
            reason: (proposedPortfolioRisk.reasons || ['PROPOSED_PORTFOLIO_RISK_BLOCK']).join(' '),
          });
          continue;
        }
        const orderRisk = evaluateShortPutOrderRisk({
          symbol: candidate.symbol,
          contracts: 1,
          premiumPerShare: candidate.bid ?? 0,
          equity: risk.equity,
        });
        if (!orderRisk.allowed) {
          skippedByRiskGates.push({
            symbol: candidate.symbol,
            gate: 'SINGLE_TRADE_RISK',
            reason: orderRisk.reason || 'SINGLE_TRADE_RISK_BLOCK',
          });
          continue;
        }
        candidateEntries.push({
          ...candidate,
          proposedPortfolioRisk: {
            status: proposedPortfolioRisk.status,
            allowNewEntries: proposedPortfolioRisk.allowNewEntries,
            reasons: proposedPortfolioRisk.reasons,
            equity: proposedPortfolioRisk.equity,
          },
          orderRisk: {
            allowed: orderRisk.allowed,
            maxLossUsd: orderRisk.maxLossUsd,
            maxLossPct: orderRisk.maxLossPct,
          },
        });
        projectedOrders.push({
          symbol: candidate.symbol,
          asset_class: 'us_option',
          side: 'sell',
          qty: 1,
          status: 'new',
        });
      }
    }
    const completedAt = now();
    const capturedAt = new Date(completedAt).toISOString();
    const activeMemoryPolicy = deltaPolicy.calibratedMaxDelta === null &&
      profitTakePolicy.calibratedProfitTakePct === null
      ? null
      : {
          ...(deltaPolicy.calibratedMaxDelta !== null
            ? { calibratedMaxDelta: deltaPolicy.calibratedMaxDelta }
            : {}),
          ...(profitTakePolicy.calibratedProfitTakePct !== null
            ? { calibratedProfitTakePct: profitTakePolicy.calibratedProfitTakePct }
            : {}),
          learningIterations: Number.isFinite(Number(portfolio.activeMemory?.learningIterations))
            ? Math.max(0, Math.floor(Number(portfolio.activeMemory?.learningIterations)))
            : 0,
          lastUpdated: typeof portfolio.activeMemory?.lastUpdated === 'string'
            ? portfolio.activeMemory.lastUpdated.slice(0, 40)
            : null,
        };
    const configInput = {
      underlyings,
      targetDelta: deltaPolicy.configuredTargetDelta,
      effectiveTargetDelta: deltaPolicy.effectiveTargetDelta,
      activeMemory: activeMemoryPolicy,
      minDte,
      maxDte: minDte + 14,
      maxOpenPositions,
      profitTakePercent: profitTakePolicy.configuredProfitTakePercent,
      effectiveProfitTakePercent: profitTakePolicy.effectiveProfitTakePercent,
      tradingWarzStrictFilter: Boolean(portfolio.tradingWarzStrictFilter),
    };
    const brokerSnapshotInput = buildShadowBrokerSnapshot(overview, 'OPTION');
    const marketDataInput = {
      provider: 'ALPACA_OPTIONS',
      underlyingProvider: 'YAHOO_FINANCE',
      underlyingInputs,
      underlyingErrors,
      feed: snapshots.feed,
      fetchedAt: snapshots.fetchedAt,
      contracts,
      snapshots: snapshots.snapshots,
      errors: [...scanErrors].sort((a, b) => a.underlying.localeCompare(b.underlying)),
      evaluationTimes: { underlyingFetchedAtMs, riskNowMs, contractEvaluationNowMs, ...(snapshotFallbackNowMs !== null ? { snapshotFallbackNowMs } : {}), decisionNowMs },
    };
    const inputManifest = createShadowInputManifest({
      assetClass: 'OPTION',
      strategyVersion: 'SERVER_OPTION_SHADOW_V3',
      capturedAt,
      config: configInput,
      brokerSnapshot: brokerSnapshotInput,
      marketData: marketDataInput,
      marketHealth,
    });
    const replayInputs = buildShadowReplayInputs({
      assetClass: 'OPTION',
      strategyVersion: 'SERVER_OPTION_SHADOW_V3',
      capturedAt,
      config: configInput,
      brokerSnapshot: brokerSnapshotInput,
      marketData: marketDataInput,
      marketHealth,
    });
    const configDigest = inputManifest.configDigest;
    const inputDigest = digestShadowInput({
      config: configInput,
      brokerSnapshot: brokerSnapshotInput,
      marketData: marketDataInput,
      marketHealth,
    });

    return {
      mode: 'SHADOW' as const,
      assetClass: 'OPTION' as const,
      source: 'SERVER_OPTION_SHADOW_V3' as const,
      status: 'EVALUATED' as const,
      startedAt: new Date(startedAt).toISOString(),
      completedAt: new Date(completedAt).toISOString(),
      durationMs: Math.max(0, completedAt - startedAt),
      configDigest,
      inputDigest,
      inputManifest,
      replayInputs,
      marketData: {
        provider: 'ALPACA_OPTIONS',
        feed: 'OPRA',
        fetchedAt: snapshots.fetchedAt,
        snapshotCount: snapshots.snapshots.length,
        underlyingCandidates: marketCandidates.length,
        underlyingErrors: underlyingErrors.length,
      },
      portfolio: {
        openOptionPositions: currentOpenPositions.length,
        maxOpenPositions,
        openSlots,
        optionsApprovalLevel: optionsLevel,
        profitTakePercent,
        configuredProfitTakePercent: profitTakePolicy.configuredProfitTakePercent,
        effectiveProfitTakePercent: profitTakePolicy.effectiveProfitTakePercent,
        calibratedProfitTakePct: profitTakePolicy.calibratedProfitTakePct,
        configuredTargetDelta: deltaPolicy.configuredTargetDelta,
        effectiveTargetDelta: deltaPolicy.effectiveTargetDelta,
        calibratedMaxDelta: deltaPolicy.calibratedMaxDelta,
      },
      risk: {
        status: risk.status,
        allowNewEntries: risk.allowNewEntries,
        reasons: risk.reasons,
        equity: risk.equity,
      },
      scan: {
        requestedUnderlyings: underlyings.length,
        contractsEvaluated: contracts.length,
        usableCandidates: candidates.length,
        underlyingCandidates: marketCandidates.length,
        underlyingErrors,
        errors: scanErrors,
      },
      decisions: {
        strategy: 'CASH_SECURED_SHORT_PUT',
        entryBlockReasons,
        positionsToClose,
        candidateEntries,
        skippedByRiskGates,
        skippedByStrategyFilters,
        rejectedCandidateCount: Math.max(0, contracts.length - candidates.length),
      },
      execution: { ordersSubmitted: 0, brokerSideEffects: false },
    };
  }

  return { evaluate };
}
