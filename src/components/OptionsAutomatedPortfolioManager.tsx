import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Bot,
  Zap,
  TrendingUp,
  TrendingDown,
  ShieldAlert,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  RotateCcw,
  DollarSign,
  PieChart,
  Layers,
  ChevronRight,
  ChevronDown,
  ExternalLink,
  Percent,
  Play,
  Pause,
  ArrowUpRight,
  ArrowDownRight,
  Sparkles,
  Info,
  Brain,
  Download,
  RefreshCw,
  Cpu,
  GitBranch,
  Edit2,
  Sliders,
  LineChart,
  Activity,
  BarChart2,
  Award,
  Scale,
  Target,
  Search,
  Filter,
  Calendar,
  Clock,
  Flame,
} from 'lucide-react';
import {
  OptionsPortfolioAccount,
  OptionsPosition,
  OptionsTradeLog,
  OptionsPortfolioStats,
  OptionsTradeEpisode,
  loadOptionsPortfolio,
  saveOptionsPortfolio,
  initDefaultOptionsPortfolio,
  calculateOptionsStats,
  exportOptionsLogsToCSV,
  relearnOptionsMemoryFromHistory,
  exportOptionsMemoryJSON,
  OptionsTradeRecord,
  OPTIONS_COMMISSION_PER_CONTRACT_MAX,
  resolveOptionsCommissionPerContract,
  evaluateOptionPositionExitDecision,
  computeOptionMidpointLimitPrice,
  selectClosedValidDailyCandlesFrontend,
  evaluateOptionRegimePolicy,
  selectVerticalCreditSpreadCandidate,
  type OptionCandidateFunnelDiagnostic,
  type OptionsBotStrategyMode,
  type VerticalSpreadContractQuoteInput,
} from '../utils/optionsAutomatedPortfolio';
import { analyzeTradingWarzSetup, CandleOHLC } from '../utils/tradingWarzEngine';
import { analyzeMarketStructuralContext } from '../utils/marketStructuralContext';
import type { Candle } from '../utils/trullasStrategy';
import { useAlpacaPaper, fetchAlpacaOptionContracts, fetchAlpacaOptionSnapshots } from '../hooks/useAlpacaPaper';
import { useMarketHealth } from '../hooks/useMarketHealth';
import { fetchJsonSafe } from '../utils/safeFetchJson';
import { auth } from '../lib/firebase';
import { buildFirebaseAuthHeaders } from '../utils/firebaseAuthHeaders';
import {
  alpacaPositionsToOptionsPositions,
  alpacaOrdersToOptionsHistory,
  alpacaOrdersToOptionsSessionLogs,
  buildIdempotentClientOrderId,
} from '../utils/alpacaJournalSync';
import { cancelWorkingOrdersForContract } from '../utils/deterministicOrderPipeline';
import { downloadCSV } from '../utils/tradeJournal';
import {
  getMarketSessionStatus,
  getBucharestTimeFormatted,
} from '../utils/marketSession';
import {
  buildEntryMarketContextFromReport,
  formatEntryMarketContextBadge,
} from '../utils/entryMarketContext';
import type { RegimePerformanceStat } from '../utils/activeLearningEngine';
import {
  acquirePortfolioCycleLock,
  evaluateLongOptionOrderRisk,
  evaluatePortfolioRisk,
  evaluateShortPutOrderRisk,
  evaluateVerticalCreditSpreadOrderRisk,
} from '../utils/portfolioRiskEngine';
import { resolveOptionsProfitTakePolicy, resolveOptionsTargetDeltaPolicy } from '../utils/optionsDeltaPolicy';
import { compareOptionDecisionParity, createOptionDecisionInputDigest, type OptionDecisionParityReport } from '../utils/optionsDecisionParity';
import {
  calibrateTargetDteFromVolatility,
  computeAnnualizedHistoricalVolPct,
  computeVixHistoricalPercentile,
  evaluateOptionVrpSignal,
} from '../utils/optionsVrpEngine';
import {
  PUT_WRITE_20Y_BENCHMARK_SUMMARY,
  PUT_WRITE_VIX_REGIME_STATS,
  evaluatePutWriteVixVelocityRegime,
} from '../utils/putWriteHistoricalBenchmark';
import {
  loadPromotedLiveStrategyConfig,
  PROMOTED_STRATEGY_EVENT,
  type PromotedLiveStrategyConfig,
} from '../utils/strategyOptimizer';
import { TradingControlBar } from './TradingControlBar';
import { ManualOrderTicket } from './ManualOrderTicket';

interface OptionsAutomatedPortfolioManagerProps {
  onSelectSymbolForChart: (sym: string) => void;
  scannerResults?: any[];
}

export const OptionsAutomatedPortfolioManager: React.FC<OptionsAutomatedPortfolioManagerProps> = ({
  onSelectSymbolForChart,
}) => {
  const { report: marketHealth, refresh: refreshMarketHealth } = useMarketHealth();
  const {
    overview,
    loading: alpacaLoading,
    error: alpacaError,
    lastSyncSummary,
    refresh: refreshAlpaca,
    submitOrder,
    closePosition,
    cancelOrder,
  } = useAlpacaPaper({ pollMs: 30000, marketHealth });

  const [account, setAccount] = useState<OptionsPortfolioAccount>(() => loadOptionsPortfolio());
  const [mainTab, setMainTab] = useState<'journal' | 'open-positions' | 'brain'>('journal');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'OPEN' | 'EXPIRED' | 'EARLY_TP' | 'BREAKEVEN'>('ALL');
  const [sessionFilter, setSessionFilter] = useState<'ALL' | 'REGULAR' | 'PREMARKET' | 'AFTERHOURS' | '24/7'>('ALL');
  const [yearFilter, setYearFilter] = useState<'ALL' | '2026' | '2025'>('ALL');
  const [tickerFilter, setTickerFilter] = useState<'ALL' | 'SPY' | 'QQQ' | 'IWM' | 'AAPL' | 'NVDA' | 'MSFT'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedRowIds, setExpandedRowIds] = useState<Set<string>>(new Set());
  const [isCycleRunning, setIsCycleRunning] = useState(false);
  const [cycleFeedbackMessage, setCycleFeedbackMessage] = useState<string | null>(null);
  const [exportToast, setExportToast] = useState<string | null>(null);
  const [isServerShadowRunning, setIsServerShadowRunning] = useState(false);
  const [serverShadowResult, setServerShadowResult] = useState<any | null>(null);
  const [serverShadowError, setServerShadowError] = useState<string | null>(null);
  const [browserParityRun, setBrowserParityRun] = useState<{ status: string; inputDigest?: string; candidates?: any[] } | null>(null);
  const [browserParitySnapshot, setBrowserParitySnapshot] = useState<{ startedAt: string; snapshot: any; run: { status: string; inputDigest?: string; candidates?: any[] } } | null>(null);
  const [optionParityReport, setOptionParityReport] = useState<OptionDecisionParityReport | null>(null);
  const [candidateFunnel, setCandidateFunnel] = useState<OptionCandidateFunnelDiagnostic[]>([]);
  const [lastFunnelAt, setLastFunnelAt] = useState<string | null>(null);
  const [promotedLiveConfig, setPromotedLiveConfig] = useState<PromotedLiveStrategyConfig | null>(() =>
    loadPromotedLiveStrategyConfig()
  );

  const isAlpacaConnected = Boolean(overview?.configured && overview?.account);

  // Live Market Time & Countdown
  const [currentTime, setCurrentTime] = useState(new Date());

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const overviewRef = useRef(overview);
  overviewRef.current = overview;
  const marketHealthRef = useRef(marketHealth);
  marketHealthRef.current = marketHealth;
  const accountRef = useRef<OptionsPortfolioAccount>(account);
  const autoCycleInFlightRef = useRef<boolean>(false);
  const cycleAbortRef = useRef<AbortController | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    accountRef.current = account;
  }, [account]);

  useEffect(() => {
    isMountedRef.current = true;
    const syncPromoted = () => setPromotedLiveConfig(loadPromotedLiveStrategyConfig());
    window.addEventListener(PROMOTED_STRATEGY_EVENT, syncPromoted);
    return () => {
      isMountedRef.current = false;
      cycleAbortRef.current?.abort();
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      window.removeEventListener(PROMOTED_STRATEGY_EVENT, syncPromoted);
    };
  }, []);

  const liveOptionsAccount = useMemo<OptionsPortfolioAccount>(() => {
    if (!overview?.configured || !overview?.account) {
      return {
        ...initDefaultOptionsPortfolio(0),
        isAutoPilotActive: account.isAutoPilotActive,
        targetDelta: account.targetDelta,
        profitTakePercent: account.profitTakePercent,
        minDte: account.minDte,
        maxOpenPositions: account.maxOpenPositions,
        tradingWarzStrictFilter: account.tradingWarzStrictFilter,
        activeMemory: account.activeMemory,
      };
    }

    const liveProfitTakePolicy = resolveOptionsProfitTakePolicy(
      account.profitTakePercent,
      account.activeMemory?.calibratedProfitTakePct,
    );
    const livePositions = alpacaPositionsToOptionsPositions(
      overview.optionPositions || [],
      overview.orders || [],
      liveProfitTakePolicy.effectiveProfitTakePercent
    );
    const liveHistory = alpacaOrdersToOptionsHistory(
      overview.orders || [],
      overview.fills || [],
      overview.fillHistoryComplete === true,
    );
    const liveLogs = alpacaOrdersToOptionsSessionLogs(
      overview.orders || [],
      overview.fills || [],
      overview.fillHistoryComplete === true,
      overview.orderHistoryComplete === true,
    );
    const totalRealized = Number(liveHistory.reduce((s, r) => s + r.profitDollars, 0).toFixed(2));
    const totalUnrealized = Number(livePositions.reduce((s, p) => s + p.unrealizedPnL, 0).toFixed(2));
    const dailyThetaAvailable = livePositions.every(position => position.greeksAvailable !== false);
    const totalDailyTheta = dailyThetaAvailable
      ? Number(livePositions.reduce((s, p) => s + p.dailyTheta, 0).toFixed(2))
      : 0;

    return {
      startingBalance: overview.account.last_equity || overview.account.equity,
      cash: overview.account.options_buying_power || overview.account.cash,
      equity: overview.account.equity,
      totalRealizedIncome: totalRealized,
      unrealizedPnL: totalUnrealized,
      dailyThetaIncome: totalDailyTheta,
      dailyThetaAvailable,
      positions: livePositions,
      tradeHistory: liveHistory,
      legacyHistory: [],
      sessionLogs: liveLogs,
      isAutoPilotActive: account.isAutoPilotActive,
      targetDelta: account.targetDelta,
      profitTakePercent: account.profitTakePercent,
      minDte: account.minDte,
      maxOpenPositions: account.maxOpenPositions,
      optionStrategyMode: account.optionStrategyMode || 'BOTH',
      tradingWarzStrictFilter: account.tradingWarzStrictFilter,
      useDynamicDteCalibration: account.useDynamicDteCalibration ?? true,
      lastUpdated: overview.fetchedAt,
      activeMemory: account.activeMemory,
    };
  }, [overview, account]);

  const fetchLiveOptionsCandidates = async (signal?: AbortSignal) => {
    const targets = ['SPY', 'QQQ', 'IWM', 'AAPL', 'NVDA', 'MSFT'];
    const settled = await Promise.all(
      targets.map(async (symbol) => {
        try {
          const resp = await fetchJsonSafe<{ candles?: any[] }>(
            `/api/candles?symbol=${encodeURIComponent(symbol)}&timeframe=1d&range=6mo`,
            { signal }
          );
          if (!resp.ok || !resp.data) {
            return { symbol, error: resp.error || 'UNDERLYING_MARKET_DATA_UNAVAILABLE', providerError: true, rawCandles: [], candidate: null };
          }
          const bars = Array.isArray(resp.data?.candles) ? resp.data.candles : [];
          const normalizedCandles: Candle[] = bars.map((b: any, idx: number) => ({
            timestamp: Number(b.timestamp ?? Date.now() - (bars.length - idx) * 86400000),
            dateStr: String(b.dateStr ?? ''),
            open: Number(b.open ?? b.close),
            high: Number(b.high ?? b.close),
            low: Number(b.low ?? b.close),
            close: Number(b.close),
            volume: Number(b.volume ?? 0),
          }));
          const closedSanitized = selectClosedValidDailyCandlesFrontend(normalizedCandles);
          const analysisCandles = closedSanitized.length >= 5 ? closedSanitized : normalizedCandles;
          if (analysisCandles.length < 5) {
            return { symbol, error: 'INSUFFICIENT_UNDERLYING_CANDLES', providerError: false, rawCandles: normalizedCandles, candidate: null };
          }
          const latestClose = Number(analysisCandles[analysisCandles.length - 1]?.close);
          if (!Number.isFinite(latestClose) || latestClose <= 0) {
            return { symbol, error: 'INVALID_UNDERLYING_PRICE', providerError: false, rawCandles: normalizedCandles, candidate: null };
          }
          return {
            symbol,
            error: undefined,
            providerError: false,
            rawCandles: normalizedCandles,
            candidate: {
              symbol,
              currentPrice: latestClose,
              fullCandles: analysisCandles,
              candles: analysisCandles.map((b) => ({
                open: b.open,
                high: b.high,
                low: b.low,
                close: b.close,
              })) as CandleOHLC[],
            },
          };
        } catch (error) {
          return {
            symbol,
            error: error instanceof Error ? error.message.slice(0, 200) : 'UNDERLYING_MARKET_DATA_ERROR',
            providerError: true,
            rawCandles: [],
            candidate: null,
          };
        }
      })
    );
    return {
      candidates: settled.map((item) => item.candidate).filter((item): item is NonNullable<typeof item> => item !== null),
      underlyingInputs: settled.map((item) => ({
        symbol: item.symbol,
        status: item.error ? 'ERROR' : 'READY',
        providerError: Boolean(item.providerError),
        ...(item.error ? { error: item.error } : {}),
        rawCandles: item.rawCandles,
      })),
      underlyingErrors: settled.filter((item) => item.error).map((item) => ({ symbol: item.symbol, error: item.error })),
    };
  };

  // Run autonomous Alpaca Paper options cycle (shared by button & scheduler)
  const executeAlpacaOptionsCycle = async (signal?: AbortSignal, fromScheduler = false) => {
    const releasePortfolioLock = acquirePortfolioCycleLock('options');
    if (!releasePortfolioLock) {
      if (!fromScheduler && isMountedRef.current) {
        setCycleFeedbackMessage('Another portfolio automation cycle is running. Options cycle skipped to prevent overlapping orders.');
      }
      return;
    }
    try {
    const activeOverview = overviewRef.current;
    if (!activeOverview?.configured || !activeOverview?.account) {
      if (!fromScheduler && isMountedRef.current) {
        setCycleFeedbackMessage(
          'Alpaca Paper is not configured. Set APCA_API_KEY_ID and APCA_API_SECRET_KEY in server .env to execute Paper options orders.'
        );
      }
      return;
    }

    const latestAccount = accountRef.current;
    setBrowserParityRun(null);
    setBrowserParitySnapshot(null);
    setOptionParityReport(null);
    const browserCycleStartedAtMs = Date.now();
    const parityCandidateEntries: Array<Record<string, any>> = [];
    const parityContracts: Array<Record<string, any>> = [];
    const paritySnapshots: Array<Record<string, any>> = [];
    const parityScanErrors: Array<{ underlying: string; error: string }> = [];
    let paritySnapshotsFetchedAt = '';
    const marketCapture = await fetchLiveOptionsCandidates(signal);
    const marketCandidates = marketCapture.candidates;
    const parityUnderlyingInputs = marketCapture.underlyingInputs;
    const underlyingFetchedAtMs = Date.now();
    if (!isMountedRef.current || signal?.aborted || marketCandidates.length === 0) {
      if (!fromScheduler && isMountedRef.current) {
        setCycleFeedbackMessage('Cycle aborted: live SPY / QQQ / IWM / AAPL / NVDA / MSFT market feeds unavailable.');
      }
      return;
    }

    const actionsLog: string[] = [];
    const profitTakePolicy = resolveOptionsProfitTakePolicy(
      latestAccount.profitTakePercent,
      latestAccount.activeMemory?.calibratedProfitTakePct,
    );
    const profitTakePercent = profitTakePolicy.effectiveProfitTakePercent;
    if (
      profitTakePolicy.calibratedProfitTakePct !== null &&
      profitTakePolicy.effectiveProfitTakePercent < profitTakePolicy.configuredProfitTakePercent
    ) {
      actionsLog.push(
        `Active Memory capped profit-take threshold from ${profitTakePolicy.configuredProfitTakePercent.toFixed(1)}% to ${profitTakePolicy.effectiveProfitTakePercent.toFixed(1)}%.`
      );
    }
    const riskNowMs = Date.now();
    const currentOpenPositions = alpacaPositionsToOptionsPositions(
      activeOverview.optionPositions || [],
      activeOverview.orders || [],
      profitTakePercent
    );
    const portfolioRisk = evaluatePortfolioRisk({
      account: activeOverview.account,
      positions: [
        ...(activeOverview.equityPositions || []),
        ...(activeOverview.optionPositions || []),
      ],
      openOrders: activeOverview.orders || [],
      equityHistory: activeOverview.portfolioHistory || [],
      fetchedAt: activeOverview.fetchedAt,
      now: new Date(riskNowMs),
    });
    if (!portfolioRisk.allowNewEntries) {
      actionsLog.push(`Portfolio risk gate ${portfolioRisk.status}: ${portfolioRisk.reasons.join(' ')} New option entries blocked; risk-reducing exits remain enabled.`);
    }

    // 1. Evaluate open Alpaca OCC option positions for TP / DTE / Stop-Loss / Strike Defense exits (Deterministic: #1 Cancel -> #2 Close)
    const liveSpotBySymbol = new Map(marketCandidates.map((c) => [c.symbol.toUpperCase(), c.currentPrice]));
    for (const pos of currentOpenPositions) {
      const exitDecision = evaluateOptionPositionExitDecision(
        pos,
        profitTakePercent,
        liveSpotBySymbol.get(pos.ticker.toUpperCase()),
      );
      if (exitDecision.shouldExit) {
        const cancelRes = await cancelWorkingOrdersForContract({
          symbol: pos.contract,
          openOrders: activeOverview.orders || [],
          cancelOrder,
        });
        if (!cancelRes.ok) {
          actionsLog.push(`Halted close ${pos.contract}: ${cancelRes.errors[0]}`);
          continue;
        }
        if (cancelRes.cancelledCount > 0) {
          actionsLog.push(`Cancelled ${cancelRes.cancelledCount} working order(s) on ${pos.contract}`);
        }
        const res = await closePosition(pos.contract, { cancelOrders: true });
        if (res.ok) {
          actionsLog.push(`Closed ${pos.contract} [${exitDecision.reasonCode}]: ${exitDecision.reason}`);
        } else if (res.error) {
          actionsLog.push(`Exit rejected ${pos.contract}: ${res.error}`);
        }
      }
    }

    // 2. Scan for new short put / vertical credit spread / long opportunities if under maxOpenPositions
    const openUnderlyings = new Set(currentOpenPositions.map((p) => p.ticker));
    const pendingSymbols = new Set<string>();
    for (const o of activeOverview.orders || []) {
      if (!['new', 'accepted', 'pending_new', 'partially_filled'].includes(o.status)) continue;
      if (o.symbol) pendingSymbols.add(o.symbol.toUpperCase());
      if (Array.isArray(o.legs)) {
        for (const leg of o.legs) {
          if (leg?.symbol) pendingSymbols.add(String(leg.symbol).toUpperCase());
        }
      }
    }

    let openSlots = Math.max(0, latestAccount.maxOpenPositions - currentOpenPositions.length);
    const optionsLevel = activeOverview.account.options_approved_level ?? 0;
    const activeHealth = marketHealthRef.current || (await refreshMarketHealth(false));
    const optionsCrashHalted =
      activeHealth !== null &&
      (activeHealth.current.safetyStatus === 'CRASH_DEFENSE' || !activeHealth.current.allowNewEntries);

    const strategyMode: OptionsBotStrategyMode = latestAccount.optionStrategyMode || 'BOTH';
    const allowShortPut = strategyMode === 'SELL_PUT' || strategyMode === 'BOTH';
    const allowCreditSpread = strategyMode === 'CREDIT_SPREAD' || strategyMode === 'BOTH';
    const allowLongBuy = strategyMode === 'BUY_LONG' || strategyMode === 'BOTH';
    const useDynamicDte = latestAccount.useDynamicDteCalibration !== false;

    const projectedOrders = [...(activeOverview.orders || [])];
    const regimePolicy = evaluateOptionRegimePolicy(latestAccount.activeMemory?.regimeStats, activeHealth);
    if (regimePolicy.shouldThrottleWeakSetups) {
      actionsLog.push(`Active Memory Regime Filter active (${regimePolicy.note}): restricting entries to A+ TradingWarz setups.`);
    }

    const funnelDiagnostics: OptionCandidateFunnelDiagnostic[] = [];
    const buildGlobalDteNote = (hv30: number | null) => {
      const liveVixSpot = activeHealth?.current.vix ?? null;
      const vixPct = computeVixHistoricalPercentile(liveVixSpot);
      const vrpRegime =
        vixPct !== null && vixPct >= 70 ? 'VRP_RICH' : vixPct !== null && vixPct < 35 ? 'VRP_CHEAP' : 'VRP_FAIR';
      const cal = calibrateTargetDteFromVolatility({
        baseMinDte: latestAccount.minDte,
        strategyIntent: allowCreditSpread ? 'CREDIT_SPREAD' : allowLongBuy && !allowShortPut ? 'LONG_DIRECTIONAL' : 'SHORT_PUT',
        vixSpot: liveVixSpot,
        vrpAssessment: vixPct !== null ? { vrpRegime, vrpSpreadPct: null, vixHistoricalPercentile: vixPct, vrpHistoricalPercentile: null } : null,
      });
      return {
        cal,
        dteLabel: useDynamicDte ? `${cal.minDte}–${cal.maxDte}d (${cal.regimeTag})` : `${latestAccount.minDte}–${latestAccount.minDte + 14}d`,
      };
    };

    const contractEvaluationNowMs = Date.now();
    if (openSlots > 0 && !portfolioRisk.allowNewEntries) {
      // The portfolio-wide gate is authoritative for both equity and options entries.
      const globalBlock = portfolioRisk.reasons.join(' ') || `Portfolio risk ${portfolioRisk.status}`;
      for (const cand of marketCandidates) {
        const tw = analyzeTradingWarzSetup(cand.candles, cand.currentPrice);
        const hv30 = computeAnnualizedHistoricalVolPct(cand.fullCandles, 30);
        const { dteLabel } = buildGlobalDteNote(hv30);
        funnelDiagnostics.push({
          symbol: cand.symbol,
          spotPrice: cand.currentPrice,
          patternLabel: tw.patternLabel,
          setupGrade: tw.setupGrade,
          direction: tw.fibLevels.isUptrendSwing ? 'BULLISH' : 'NEUTRAL',
          structuralRegime: 'PORTFOLIO_GATE',
          hv30Pct: hv30,
          vrpSpreadPct: null,
          calibratedDteLabel: dteLabel,
          modeEvaluated: strategyMode,
          outcome: 'SKIPPED',
          reason: `Portfolio Risk Gate (${portfolioRisk.status}): ${globalBlock}`,
        });
      }
    } else if (openSlots > 0 && optionsCrashHalted && activeHealth) {
      const netVolStr =
        activeHealth.current.netVolume1MBillions < 0
          ? `-$${Math.abs(activeHealth.current.netVolume1MBillions).toFixed(1)}B`
          : `+$${activeHealth.current.netVolume1MBillions.toFixed(1)}B`;
      const crashMsg = `Market Health Crash Defense halted new options entries (Health ${activeHealth.current.score}/100 ${activeHealth.current.label}, VIX ${
        activeHealth.current.vix !== null ? activeHealth.current.vix.toFixed(1) : 'N/A'
      }, 1M Net Vol ${netVolStr})`;
      actionsLog.push(crashMsg);
      for (const cand of marketCandidates) {
        const tw = analyzeTradingWarzSetup(cand.candles, cand.currentPrice);
        const hv30 = computeAnnualizedHistoricalVolPct(cand.fullCandles, 30);
        const { dteLabel } = buildGlobalDteNote(hv30);
        funnelDiagnostics.push({
          symbol: cand.symbol,
          spotPrice: cand.currentPrice,
          patternLabel: tw.patternLabel,
          setupGrade: tw.setupGrade,
          direction: tw.fibLevels.isUptrendSwing ? 'BULLISH' : 'NEUTRAL',
          structuralRegime: 'CRASH_DEFENSE',
          hv30Pct: hv30,
          vrpSpreadPct: null,
          calibratedDteLabel: dteLabel,
          modeEvaluated: strategyMode,
          outcome: 'SKIPPED',
          reason: crashMsg,
        });
      }
    } else if (openSlots > 0 && optionsLevel < 1) {
      const lvlMsg = `Alpaca Paper Options Level ${optionsLevel} detected. Enable Options Level 1+ in Alpaca Paper settings to route option orders.`;
      actionsLog.push(lvlMsg);
      for (const cand of marketCandidates) {
        const tw = analyzeTradingWarzSetup(cand.candles, cand.currentPrice);
        const hv30 = computeAnnualizedHistoricalVolPct(cand.fullCandles, 30);
        const { dteLabel } = buildGlobalDteNote(hv30);
        funnelDiagnostics.push({
          symbol: cand.symbol,
          spotPrice: cand.currentPrice,
          patternLabel: tw.patternLabel,
          setupGrade: tw.setupGrade,
          direction: tw.fibLevels.isUptrendSwing ? 'BULLISH' : 'NEUTRAL',
          structuralRegime: `OPT_LVL_${optionsLevel}`,
          hv30Pct: hv30,
          vrpSpreadPct: null,
          calibratedDteLabel: dteLabel,
          modeEvaluated: strategyMode,
          outcome: 'SKIPPED',
          reason: lvlMsg,
        });
      }
    } else if (openSlots > 0) {
      if ((allowShortPut || allowCreditSpread) && optionsLevel < 2) {
        actionsLog.push(
          `Options Level ${optionsLevel} cannot sell short puts or vertical credit spreads (Level 2+ required); scanning Long Call/Put entries only.`
        );
      }

      for (const cand of marketCandidates) {
        const twAnalysis = analyzeTradingWarzSetup(cand.candles, cand.currentPrice);
        const structural = analyzeMarketStructuralContext({
          symbol: cand.symbol,
          dailyCandles: cand.fullCandles,
        });
        const candHv30Pct = computeAnnualizedHistoricalVolPct(cand.fullCandles, 30);
        const liveVixSpot = activeHealth?.current.vix ?? null;
        const liveVix5dChangePct = activeHealth?.current.vix5dChangePct ?? null;
        const { cal: defaultCreditDteCal } = buildGlobalDteNote(candHv30Pct);
        const creditMinDte = useDynamicDte ? defaultCreditDteCal.minDte : latestAccount.minDte;
        const creditMaxDte = useDynamicDte ? defaultCreditDteCal.maxDte : latestAccount.minDte + 14;
        const longVixPct = computeVixHistoricalPercentile(liveVixSpot);
        const longVrpRegime =
          longVixPct !== null && longVixPct >= 70 ? 'VRP_RICH' : longVixPct !== null && longVixPct < 35 ? 'VRP_CHEAP' : 'VRP_FAIR';
        const longDteCal = calibrateTargetDteFromVolatility({
          baseMinDte: latestAccount.minDte,
          strategyIntent: 'LONG_DIRECTIONAL',
          vixSpot: liveVixSpot,
          vrpAssessment: longVixPct !== null ? { vrpRegime: longVrpRegime, vrpSpreadPct: null, vixHistoricalPercentile: longVixPct, vrpHistoricalPercentile: null } : null,
        });
        const longMinDte = useDynamicDte ? longDteCal.minDte : Math.max(7, latestAccount.minDte);
        const longMaxDte = useDynamicDte ? longDteCal.maxDte : Math.max(latestAccount.minDte + 21, 35);
        const defaultDteLabel = `${creditMinDte}–${creditMaxDte}d (${defaultCreditDteCal.regimeTag})`;
        const setupDirection: OptionCandidateFunnelDiagnostic['direction'] = twAnalysis.fibLevels.isUptrendSwing
          ? 'BULLISH'
          : structural && structural.mtfVolumeSentiment <= -4
          ? 'BEARISH'
          : 'NEUTRAL';

        const baseFunnel = {
          symbol: cand.symbol,
          spotPrice: cand.currentPrice,
          patternLabel: twAnalysis.patternLabel,
          setupGrade: twAnalysis.setupGrade,
          direction: setupDirection,
          structuralRegime: structural?.regime || 'NORMAL',
          hv30Pct: candHv30Pct,
          vrpSpreadPct: null as number | null,
          calibratedDteLabel: defaultDteLabel,
        };

        if (openSlots <= 0) {
          funnelDiagnostics.push({
            ...baseFunnel,
            modeEvaluated: strategyMode,
            outcome: 'SKIPPED',
            reason: `Max simultaneous option positions (${latestAccount.maxOpenPositions}) filled during this cycle.`,
          });
          continue;
        }
        if (openUnderlyings.has(cand.symbol)) {
          funnelDiagnostics.push({
            ...baseFunnel,
            modeEvaluated: strategyMode,
            outcome: 'SKIPPED',
            reason: `Open option position already exists in ${cand.symbol} (one position per underlying).`,
          });
          continue;
        }

        if (
          (activeHealth?.current.safetyStatus === 'CAUTIOUS' || regimePolicy.shouldThrottleWeakSetups) &&
          twAnalysis.setupGrade !== 'A+'
        ) {
          funnelDiagnostics.push({
            ...baseFunnel,
            modeEvaluated: strategyMode,
            outcome: 'SKIPPED',
            reason: `Market Guard CAUTIOUS / Active Memory throttle requires A+ TradingWarz setup; detected ${twAnalysis.setupGrade} (${twAnalysis.patternLabel}).`,
          });
          continue;
        }
        if (
          twAnalysis.setupGrade !== 'A+' &&
          twAnalysis.setupGrade !== 'A' &&
          latestAccount.tradingWarzStrictFilter
        ) {
          funnelDiagnostics.push({
            ...baseFunnel,
            modeEvaluated: strategyMode,
            outcome: 'SKIPPED',
            reason: `Strict TradingWarz filter active: requires Grade A+ or A; detected Grade ${twAnalysis.setupGrade} (${twAnalysis.patternLabel}).`,
          });
          continue;
        }

        let placedForUnderlying = false;
        let lastUnderlyingSkipReason = '';
        let lastStrategyAttempted: string = strategyMode;
        let lastMaxLossPct: number | undefined;
        let lastVrpSpreadPct: number | null = null;
        let lastSelectedContract: string | undefined;

        const anchoredMaxStrike =
          structural?.recommendedPutFloor && Number.isFinite(structural.recommendedPutFloor)
            ? Number(Math.min(twAnalysis.recommendedPutStrike, structural.recommendedPutFloor * 0.995).toFixed(2))
            : twAnalysis.recommendedPutStrike;
        const deltaPolicy = resolveOptionsTargetDeltaPolicy(
          latestAccount.targetDelta,
          latestAccount.activeMemory?.calibratedMaxDelta,
        );
        const targetDelta = deltaPolicy.effectiveTargetDelta;

        // Path A1: Cash-Secured Short Put (SELL) — attempted when SELL_PUT or when BOTH fits under 1% naked collateral
        const nakedNotionalPct = ((anchoredMaxStrike * 100) / Math.max(1, portfolioRisk.equity)) * 100;
        const skipNakedBecauseSpreadBetter = strategyMode === 'BOTH' && nakedNotionalPct > 1.05;
        if (allowShortPut && optionsLevel >= 2 && !skipNakedBecauseSpreadBetter) {
          lastStrategyAttempted = 'SHORT_PUT';
          if (structural?.regime === 'IN_VOLUME_GAP') {
            lastUnderlyingSkipReason = `Skipped short put: LVN Volume Gap air pocket ($${structural.activeVolumeGap?.low.toFixed(0)}–$${structural.activeVolumeGap?.high.toFixed(0)})`;
            actionsLog.push(`Skipped ${cand.symbol} short put (${lastUnderlyingSkipReason})`);
          } else if (structural && structural.mtfVolumeSentiment <= -6 && !structural.isChurnAbsorption) {
            lastUnderlyingSkipReason = `Skipped short put: Heavy MTF Vol Sell (${structural.mtfVolumeSentiment}/10 without absorption)`;
            actionsLog.push(`Skipped ${cand.symbol} short put (${lastUnderlyingSkipReason})`);
          } else {
            const chainRes = await fetchAlpacaOptionContracts({
              underlying: cand.symbol,
              type: 'put',
              minDte: creditMinDte,
              maxDte: creditMaxDte,
              maxStrike: anchoredMaxStrike,
              limit: 12,
            });
            if (!chainRes.ok) {
              lastUnderlyingSkipReason = chainRes.error || 'OPTIONS_DATA_ERROR';
              parityScanErrors.push({ underlying: cand.symbol, error: lastUnderlyingSkipReason });
            } else if (chainRes.contracts.length === 0) {
              lastUnderlyingSkipReason = `No put contracts matched DTE ${creditMinDte}–${creditMaxDte}d below strike $${anchoredMaxStrike.toFixed(0)}`;
            } else {
              parityContracts.push(...chainRes.contracts);
              const tradable = chainRes.contracts
                .filter((c) => c.tradable && !pendingSymbols.has(c.symbol.toUpperCase()))
                .sort((a, b) => b.strike_price - a.strike_price);
              if (tradable.length === 0) {
                lastUnderlyingSkipReason = 'All matching put contracts are non-tradable or already have pending orders.';
              } else {
                const snapshotRes = await fetchAlpacaOptionSnapshots(tradable.slice(0, 100).map((c) => c.symbol), 'opra');
                if (!snapshotRes.ok) {
                  lastUnderlyingSkipReason = `Option quotes unavailable: ${snapshotRes.error || 'feed error'}`;
                  actionsLog.push(`Skipped ${cand.symbol} short put: ${lastUnderlyingSkipReason}`);
                } else {
                  paritySnapshots.push(...snapshotRes.snapshots);
                  paritySnapshotsFetchedAt = new Date().toISOString();
                  const snapshotsBySymbol = new Map(snapshotRes.snapshots.map((snapshot) => [snapshot.symbol, snapshot]));
                  const candidates = tradable
                    .map((contract) => {
                      const quote = snapshotsBySymbol.get(contract.symbol.toUpperCase());
                      const vrp = evaluateOptionVrpSignal({
                        impliedVolatility: quote?.impliedVolatility,
                        hv30PctOverride: candHv30Pct,
                        vixSpot: liveVixSpot,
                        vix5dChangePct: liveVix5dChangePct,
                      });
                      return { contract, quote, vrp };
                    })
                    .filter((item) => {
                      const quote = item.quote;
                      return Boolean(
                        quote?.isUsable &&
                        quote.bidPrice !== null && quote.bidPrice >= 0.15 &&
                        quote.askPrice !== null && quote.askPrice >= quote.bidPrice &&
                        quote.spreadPercent !== null && quote.spreadPercent <= 20 &&
                        quote.delta !== null && Math.abs(quote.delta) >= Math.max(0.08, targetDelta - 0.04) &&
                        Math.abs(quote.delta) <= Math.min(0.16, targetDelta + 0.04) &&
                        item.vrp.shortPutEligible
                      );
                    })
                    .sort((a, b) =>
                      (Math.abs(Math.abs(a.quote!.delta!) - targetDelta) - a.vrp.scoreBonusForShortPut * 0.0005) -
                      (Math.abs(Math.abs(b.quote!.delta!) - targetDelta) - b.vrp.scoreBonusForShortPut * 0.0005) ||
                      (a.quote!.spreadPercent! - b.quote!.spreadPercent!)
                    );
                  const chosenCandidate = candidates[0];
                  if (chosenCandidate) {
                    const chosen = chosenCandidate.contract;
                    const chosenQuote = chosenCandidate.quote!;
                    const chosenVrp = chosenCandidate.vrp;
                    const limitPrice = computeOptionMidpointLimitPrice(
                      chosenQuote.bidPrice!,
                      chosenQuote.askPrice!,
                      'sell',
                    );
                    const proposedPortfolioRisk = evaluatePortfolioRisk({
                      account: activeOverview.account,
                      positions: [
                        ...(activeOverview.equityPositions || []),
                        ...(activeOverview.optionPositions || []),
                      ],
                      openOrders: [
                        ...projectedOrders,
                        { symbol: chosen.symbol, asset_class: 'us_option', side: 'sell' as const, qty: 1, status: 'new' },
                      ],
                      equityHistory: activeOverview.portfolioHistory || [],
                      fetchedAt: activeOverview.fetchedAt,
                      now: new Date(riskNowMs),
                    });
                    const orderRisk = evaluateShortPutOrderRisk({
                      symbol: chosen.symbol,
                      contracts: 1,
                      premiumPerShare: limitPrice,
                      equity: portfolioRisk.equity,
                    });
                    lastMaxLossPct = orderRisk.maxLossPct;
                    lastVrpSpreadPct = chosenVrp.vrpSpreadPct;
                    lastSelectedContract = chosen.symbol;
                    const clientOrderId = buildIdempotentClientOrderId({
                      symbol: chosen.symbol,
                      side: 'sell',
                      qty: 1,
                      prefix: 'trullas_opt',
                    });
                    const hasDuplicateId = projectedOrders.some(
                      (o) => o.client_order_id === clientOrderId
                    );
                    if (proposedPortfolioRisk.allowNewEntries && orderRisk.allowed && !hasDuplicateId) {
                      parityCandidateEntries.push({
                        underlying: cand.symbol,
                        symbol: chosen.symbol,
                        strike: Number(chosen.strike_price),
                        expiration: String(chosen.expiration_date),
                      });
                      const orderRes = await submitOrder({
                        symbol: chosen.symbol,
                        side: 'sell',
                        qty: 1,
                        type: 'limit',
                        time_in_force: 'day',
                        client_order_id: clientOrderId,
                        entryMarketContext: buildEntryMarketContextFromReport(activeHealth, {
                          symbolStructural: structural,
                          initialRiskDollars: chosen.strike_price * 100 * 0.05,
                          assetMode: 'OPTIONS',
                        }),
                        limit_price: limitPrice,
                      }, 'BOT');

                      if (orderRes.ok) {
                        openSlots -= 1;
                        openUnderlyings.add(cand.symbol);
                        placedForUnderlying = true;
                        projectedOrders.push({
                          id: clientOrderId,
                          client_order_id: clientOrderId,
                          symbol: chosen.symbol,
                          asset_class: 'us_option',
                          side: 'sell',
                          qty: 1,
                          filled_qty: 0,
                          filled_avg_price: null,
                          type: 'limit',
                          time_in_force: 'day',
                          limit_price: limitPrice,
                          stop_price: null,
                          status: 'new',
                          submitted_at: new Date().toISOString(),
                          filled_at: null,
                        });
                        const okMsg = `Sold 1x ${chosen.symbol} @ $${limitPrice.toFixed(2)} mid (TradingWarz ${twAnalysis.patternLabel} · ${chosenVrp.shortPutNote})`;
                        actionsLog.push(okMsg);
                        funnelDiagnostics.push({
                          ...baseFunnel,
                          vrpSpreadPct: chosenVrp.vrpSpreadPct,
                          modeEvaluated: 'SHORT_PUT',
                          selectedContract: chosen.symbol,
                          maxLossPctEquity: orderRisk.maxLossPct,
                          outcome: 'SUBMITTED',
                          reason: okMsg,
                        });
                      } else if (orderRes.error) {
                        lastUnderlyingSkipReason = `Order rejected: ${orderRes.error}`;
                        actionsLog.push(`Order rejected ${chosen.symbol}: ${orderRes.error}`);
                      }
                    } else if (!hasDuplicateId) {
                      lastUnderlyingSkipReason = !orderRisk.allowed
                        ? (orderRisk.reason || 'per-trade 1% equity risk limit exceeded')
                        : (proposedPortfolioRisk.reasons.join(' ') || 'portfolio exposure cap reached');
                      actionsLog.push(`Skipped ${chosen.symbol} short put (${lastUnderlyingSkipReason})`);
                    }
                  } else {
                    const skippedUnderpriced = candHv30Pct !== null && tradable.some((c) => {
                      const q = snapshotsBySymbol.get(c.symbol.toUpperCase());
                      if (!q?.isUsable || q.delta === null) return false;
                      return !evaluateOptionVrpSignal({
                        impliedVolatility: q.impliedVolatility,
                        hv30PctOverride: candHv30Pct,
                        vixSpot: liveVixSpot,
                        vix5dChangePct: liveVix5dChangePct,
                      }).shortPutEligible;
                    });
                    lastUnderlyingSkipReason = skippedUnderpriced
                      ? `Underpriced IV vs HV30 (${candHv30Pct!.toFixed(1)}%) — short put skipped`
                      : `No OTM put cleared Delta (0.08–0.16), bid ≥ $0.15, and spread ≤ 20%`;
                    if (skippedUnderpriced) {
                      actionsLog.push(`Skipped ${cand.symbol} short put (${lastUnderlyingSkipReason})`);
                    }
                  }
                }
              }
            }
          }
        } else if (allowShortPut && skipNakedBecauseSpreadBetter) {
          lastUnderlyingSkipReason = `Naked short put collateral (~${nakedNotionalPct.toFixed(1)}% equity) > 1% cap — routing to Vertical Credit Spread`;
        }

        // Path A2: Defined-Risk Vertical Credit Spread (Bull Put / Bear Call Spread ≤ 1% Equity Risk)
        if (!placedForUnderlying && allowCreditSpread && openSlots > 0 && optionsLevel >= 2) {
          const heavyBearishFlow = Boolean(structural && structural.mtfVolumeSentiment <= -6 && !structural.isChurnAbsorption);
          const prefersBearCall = !twAnalysis.fibLevels.isUptrendSwing || heavyBearishFlow;
          const spreadIntent: 'BULL_PUT_SPREAD' | 'BEAR_CALL_SPREAD' =
            prefersBearCall ? 'BEAR_CALL_SPREAD' : 'BULL_PUT_SPREAD';
          lastStrategyAttempted = spreadIntent;

          if (spreadIntent === 'BULL_PUT_SPREAD' && structural?.regime === 'IN_VOLUME_GAP') {
            lastUnderlyingSkipReason = `Skipped Bull Put Spread: LVN Volume Gap air pocket ($${structural.activeVolumeGap?.low.toFixed(0)}–$${structural.activeVolumeGap?.high.toFixed(0)})`;
            actionsLog.push(`Skipped ${cand.symbol} Bull Put Spread (${lastUnderlyingSkipReason})`);
          } else {
            const chainType: 'put' | 'call' = spreadIntent === 'BULL_PUT_SPREAD' ? 'put' : 'call';
            const spreadChain = await fetchAlpacaOptionContracts({
              underlying: cand.symbol,
              type: chainType,
              minDte: creditMinDte,
              maxDte: creditMaxDte,
              minStrike: chainType === 'put'
                ? Number((cand.currentPrice * 0.80).toFixed(2))
                : Number((cand.currentPrice * 1.005).toFixed(2)),
              maxStrike: chainType === 'put'
                ? Number((cand.currentPrice * 0.995).toFixed(2))
                : Number((cand.currentPrice * 1.16).toFixed(2)),
              limit: 24,
            });
            if (!spreadChain.ok) {
              lastUnderlyingSkipReason = spreadChain.error || 'OPTIONS_CHAIN_UNAVAILABLE';
              parityScanErrors.push({ underlying: cand.symbol, error: lastUnderlyingSkipReason });
            } else if (spreadChain.contracts.length < 2) {
              lastUnderlyingSkipReason = `Fewer than 2 ${chainType.toUpperCase()} contracts found for DTE ${creditMinDte}–${creditMaxDte}d`;
            } else {
              const tradableSpreadLegs = spreadChain.contracts.filter(
                (c) => c.tradable && !pendingSymbols.has(c.symbol.toUpperCase()),
              );
              const snapRes = await fetchAlpacaOptionSnapshots(
                tradableSpreadLegs.slice(0, 60).map((c) => c.symbol),
                'opra',
              );
              if (!snapRes.ok) {
                lastUnderlyingSkipReason = `OPRA quotes unavailable for spread legs: ${snapRes.error || 'feed error'}`;
                actionsLog.push(`Skipped ${cand.symbol} credit spread: ${lastUnderlyingSkipReason}`);
              } else {
                const snapBySym = new Map(snapRes.snapshots.map((s) => [s.symbol.toUpperCase(), s]));
                const quoteInputs: VerticalSpreadContractQuoteInput[] = tradableSpreadLegs.map((c) => {
                  const q = snapBySym.get(c.symbol.toUpperCase());
                  return {
                    symbol: c.symbol,
                    expiration_date: c.expiration_date,
                    type: c.type,
                    strike_price: c.strike_price,
                    tradable: c.tradable,
                    quote: q
                      ? {
                          isUsable: q.isUsable,
                          bidPrice: q.bidPrice,
                          askPrice: q.askPrice,
                          spreadPercent: q.spreadPercent,
                          delta: q.delta,
                          impliedVolatility: q.impliedVolatility,
                        }
                      : null,
                  };
                });

                const spreadCandidate = selectVerticalCreditSpreadCandidate({
                  strategyType: spreadIntent,
                  underlyingPrice: cand.currentPrice,
                  equity: portfolioRisk.equity,
                  contracts: quoteInputs,
                  targetDelta: Math.min(0.24, Math.max(0.10, targetDelta + 0.04)),
                  floorOrCeilingStrike:
                    spreadIntent === 'BULL_PUT_SPREAD'
                      ? anchoredMaxStrike
                      : Number((cand.currentPrice * 1.015).toFixed(2)),
                  maxSingleOptionLossPct: 1.0,
                  minCreditPerShare: 0.15,
                  minCreditToWidthRatio: 0.12,
                  excludedSymbols: pendingSymbols,
                });

                if (!spreadCandidate.selected) {
                  lastUnderlyingSkipReason = spreadCandidate.reason;
                } else {
                  const spreadVrp = evaluateOptionVrpSignal({
                    impliedVolatility: spreadCandidate.impliedVolatility,
                    hv30PctOverride: candHv30Pct,
                    vixSpot: liveVixSpot,
                    vix5dChangePct: liveVix5dChangePct,
                  });
                  lastMaxLossPct = spreadCandidate.maxLossPct;
                  lastVrpSpreadPct = spreadVrp.vrpSpreadPct;
                  lastSelectedContract = `${spreadCandidate.shortSymbol} / ${spreadCandidate.longSymbol}`;

                  if (!spreadVrp.shortPutEligible) {
                    lastUnderlyingSkipReason = `Credit spread blocked by VRP (${spreadVrp.vrpRegime}): ${spreadVrp.shortPutNote}`;
                  } else {
                    const mlegLegs = [
                      {
                        symbol: spreadCandidate.shortSymbol,
                        side: 'sell' as const,
                        ratio_qty: 1,
                        position_intent: 'sell_to_open' as const,
                      },
                      {
                        symbol: spreadCandidate.longSymbol,
                        side: 'buy' as const,
                        ratio_qty: 1,
                        position_intent: 'buy_to_open' as const,
                      },
                    ];
                    const spreadRisk = evaluateVerticalCreditSpreadOrderRisk({
                      shortSymbol: spreadCandidate.shortSymbol,
                      longSymbol: spreadCandidate.longSymbol,
                      contracts: 1,
                      netCreditPerShare: spreadCandidate.netCreditPerShare,
                      equity: portfolioRisk.equity,
                    });
                    const proposedSpreadRisk = evaluatePortfolioRisk({
                      account: activeOverview.account,
                      positions: [
                        ...(activeOverview.equityPositions || []),
                        ...(activeOverview.optionPositions || []),
                      ],
                      openOrders: [
                        ...projectedOrders,
                        {
                          symbol: spreadCandidate.shortSymbol,
                          asset_class: 'us_option',
                          order_class: 'mleg',
                          side: 'sell' as const,
                          qty: 1,
                          status: 'new',
                          estimated_exposure_usd: spreadCandidate.maxLossUsd,
                          legs: mlegLegs,
                        },
                      ],
                      equityHistory: activeOverview.portfolioHistory || [],
                      fetchedAt: activeOverview.fetchedAt,
                      now: new Date(riskNowMs),
                    });
                    const clientOrderId = buildIdempotentClientOrderId({
                      symbol: `${spreadCandidate.shortSymbol}_${spreadCandidate.longSymbol}`,
                      side: 'sell',
                      qty: 1,
                      prefix: 'trullas_spr',
                    });
                    const hasDuplicateId = projectedOrders.some((o) => o.client_order_id === clientOrderId);
                    if (spreadRisk.allowed && proposedSpreadRisk.allowNewEntries && !hasDuplicateId) {
                      const orderRes = await submitOrder({
                        symbol: spreadCandidate.shortSymbol,
                        side: 'sell',
                        qty: 1,
                        type: 'limit',
                        time_in_force: 'day',
                        order_class: 'mleg',
                        limit_price: spreadCandidate.limitPrice,
                        client_order_id: clientOrderId,
                        legs: mlegLegs,
                        entryMarketContext: buildEntryMarketContextFromReport(activeHealth, {
                          symbolStructural: structural,
                          initialRiskDollars: spreadCandidate.maxLossUsd,
                          assetMode: 'OPTIONS',
                        }),
                      }, 'BOT');

                      if (orderRes.ok) {
                        openSlots -= 1;
                        openUnderlyings.add(cand.symbol);
                        pendingSymbols.add(spreadCandidate.shortSymbol);
                        pendingSymbols.add(spreadCandidate.longSymbol);
                        placedForUnderlying = true;
                        projectedOrders.push({
                          id: clientOrderId,
                          client_order_id: clientOrderId,
                          symbol: spreadCandidate.shortSymbol,
                          asset_class: 'us_option',
                          order_class: 'mleg',
                          legs: mlegLegs,
                          side: 'sell',
                          qty: 1,
                          filled_qty: 0,
                          filled_avg_price: null,
                          type: 'limit',
                          time_in_force: 'day',
                          limit_price: spreadCandidate.limitPrice,
                          stop_price: null,
                          status: 'new',
                          submitted_at: new Date().toISOString(),
                          filled_at: null,
                        });
                        const spreadSummary = `${spreadCandidate.spreadType === 'BULL_PUT_CREDIT_SPREAD' ? 'Bull Put' : 'Bear Call'} $${spreadCandidate.shortStrike}/$${spreadCandidate.longStrike} @ $${spreadCandidate.netCreditPerShare.toFixed(2)} cr (Max Risk $${spreadCandidate.maxLossUsd.toFixed(0)} = ${spreadCandidate.maxLossPct.toFixed(2)}% eq, POP ${spreadCandidate.popPercent}%)`;
                        actionsLog.push(`Opened 1x ${cand.symbol} ${spreadSummary}`);
                        funnelDiagnostics.push({
                          ...baseFunnel,
                          vrpSpreadPct: spreadVrp.vrpSpreadPct,
                          calibratedDteLabel: `${creditMinDte}–${creditMaxDte}d (${defaultCreditDteCal.regimeTag})`,
                          modeEvaluated: spreadIntent,
                          selectedContract: `${spreadCandidate.shortSymbol} / ${spreadCandidate.longSymbol}`,
                          maxLossPctEquity: spreadCandidate.maxLossPct,
                          outcome: 'SUBMITTED',
                          reason: spreadSummary,
                        });
                      } else if (orderRes.error) {
                        lastUnderlyingSkipReason = `Spread rejected: ${orderRes.error}`;
                        actionsLog.push(`Spread rejected ${cand.symbol}: ${orderRes.error}`);
                      }
                    } else if (!hasDuplicateId) {
                      lastUnderlyingSkipReason = !spreadRisk.allowed
                        ? (spreadRisk.reason || '1% spread loss limit exceeded')
                        : (proposedSpreadRisk.reasons.join(' ') || 'portfolio exposure cap reached');
                      actionsLog.push(`Skipped ${cand.symbol} credit spread (${lastUnderlyingSkipReason})`);
                    }
                  }
                }
              }
            }
          }
        }

        // Path B: Directional Long Option (BUY Call on bullish swing/flow, BUY Put on bearish swing/flow)
        if (!placedForUnderlying && allowLongBuy && openSlots > 0 && optionsLevel >= 1) {
          lastStrategyAttempted = 'BUY_LONG';
          const bullishSetup = twAnalysis.fibLevels.isUptrendSwing || (structural ? structural.mtfVolumeSentiment >= 2 : false);
          const longType: 'call' | 'put' = bullishSetup ? 'call' : 'put';
          const longChain = await fetchAlpacaOptionContracts({
            underlying: cand.symbol,
            type: longType,
            minDte: longMinDte,
            maxDte: longMaxDte,
            minStrike: longType === 'call' ? Number((cand.currentPrice * 0.96).toFixed(2)) : Number((cand.currentPrice * 0.88).toFixed(2)),
            maxStrike: longType === 'call' ? Number((cand.currentPrice * 1.12).toFixed(2)) : Number((cand.currentPrice * 1.04).toFixed(2)),
            limit: 16,
          });
          if (!longChain.ok) {
            lastUnderlyingSkipReason = lastUnderlyingSkipReason || longChain.error || 'LONG_CHAIN_ERROR';
          } else if (longChain.contracts.length === 0) {
            lastUnderlyingSkipReason = lastUnderlyingSkipReason || `No ${longType.toUpperCase()} contracts matched DTE ${longMinDte}–${longMaxDte}d`;
          } else {
            const tradableLong = longChain.contracts
              .filter((c) => c.tradable && !pendingSymbols.has(c.symbol.toUpperCase()))
              .sort((a, b) => Math.abs(a.strike_price - cand.currentPrice) - Math.abs(b.strike_price - cand.currentPrice));
            if (tradableLong.length > 0) {
              const snapRes = await fetchAlpacaOptionSnapshots(tradableLong.slice(0, 40).map((c) => c.symbol), 'opra');
              if (snapRes.ok) {
                const snapBySym = new Map(snapRes.snapshots.map((s) => [s.symbol, s]));
                const longCandidates = tradableLong
                  .map((contract) => {
                    const quote = snapBySym.get(contract.symbol.toUpperCase());
                    const vrp = evaluateOptionVrpSignal({
                      impliedVolatility: quote?.impliedVolatility,
                      hv30PctOverride: candHv30Pct,
                      vixSpot: liveVixSpot,
                      vix5dChangePct: liveVix5dChangePct,
                    });
                    return { contract, quote, vrp };
                  })
                  .filter((item) => {
                    const q = item.quote;
                    return Boolean(
                      q?.isUsable &&
                      q.askPrice !== null && q.askPrice >= 0.20 &&
                      q.bidPrice !== null && q.bidPrice > 0 &&
                      q.spreadPercent !== null && q.spreadPercent <= 20 &&
                      q.delta !== null && Math.abs(q.delta) >= 0.25 && Math.abs(q.delta) <= 0.70 &&
                      item.vrp.longBuyEligible
                    );
                  })
                  .sort((a, b) =>
                    (Math.abs(Math.abs(a.quote!.delta!) - 0.45) - a.vrp.scoreBonusForLongBuy * 0.001) -
                    (Math.abs(Math.abs(b.quote!.delta!) - 0.45) - b.vrp.scoreBonusForLongBuy * 0.001) ||
                    (a.quote!.spreadPercent! - b.quote!.spreadPercent!)
                  );
                const chosenLong = longCandidates[0];
                if (chosenLong) {
                  const chosen = chosenLong.contract;
                  const quote = chosenLong.quote!;
                  const chosenVrp = chosenLong.vrp;
                  const longLimit = computeOptionMidpointLimitPrice(
                    quote.bidPrice!,
                    quote.askPrice!,
                    'buy',
                  );
                  const longRisk = evaluateLongOptionOrderRisk({
                    symbol: chosen.symbol,
                    contracts: 1,
                    premiumPerShare: longLimit,
                    equity: portfolioRisk.equity,
                  });
                  lastMaxLossPct = longRisk.maxLossPct;
                  lastVrpSpreadPct = chosenVrp.vrpSpreadPct;
                  lastSelectedContract = chosen.symbol;
                  const proposedLongRisk = evaluatePortfolioRisk({
                    account: activeOverview.account,
                    positions: [
                      ...(activeOverview.equityPositions || []),
                      ...(activeOverview.optionPositions || []),
                    ],
                    openOrders: [
                      ...projectedOrders,
                      {
                        symbol: chosen.symbol,
                        asset_class: 'us_option',
                        side: 'buy' as const,
                        qty: 1,
                        status: 'new',
                        estimated_exposure_usd: longLimit * 100,
                      },
                    ],
                    equityHistory: activeOverview.portfolioHistory || [],
                    fetchedAt: activeOverview.fetchedAt,
                    now: new Date(riskNowMs),
                  });
                  const clientOrderId = buildIdempotentClientOrderId({
                    symbol: chosen.symbol,
                    side: 'buy',
                    qty: 1,
                    prefix: 'trullas_lopt',
                  });
                  const hasDup = projectedOrders.some((o) => o.client_order_id === clientOrderId);
                  if (longRisk.allowed && proposedLongRisk.allowNewEntries && !hasDup) {
                    const orderRes = await submitOrder({
                      symbol: chosen.symbol,
                      side: 'buy',
                      qty: 1,
                      type: 'limit',
                      time_in_force: 'day',
                      limit_price: longLimit,
                      client_order_id: clientOrderId,
                      entryMarketContext: buildEntryMarketContextFromReport(activeHealth, {
                        symbolStructural: structural,
                        initialRiskDollars: longLimit * 100,
                        assetMode: 'OPTIONS',
                      }),
                    }, 'BOT');
                    if (orderRes.ok) {
                      openSlots -= 1;
                      openUnderlyings.add(cand.symbol);
                      placedForUnderlying = true;
                      projectedOrders.push({
                        id: clientOrderId,
                        client_order_id: clientOrderId,
                        symbol: chosen.symbol,
                        asset_class: 'us_option',
                        side: 'buy',
                        qty: 1,
                        filled_qty: 0,
                        filled_avg_price: null,
                        type: 'limit',
                        time_in_force: 'day',
                        limit_price: longLimit,
                        stop_price: null,
                        status: 'new',
                        submitted_at: new Date().toISOString(),
                        filled_at: null,
                      });
                      const longMsg = `Bought 1x ${chosen.symbol} (${longType.toUpperCase()} @ $${longLimit.toFixed(2)} · ${chosenVrp.longBuyNote})`;
                      actionsLog.push(longMsg);
                      funnelDiagnostics.push({
                        ...baseFunnel,
                        vrpSpreadPct: chosenVrp.vrpSpreadPct,
                        calibratedDteLabel: `${longMinDte}–${longMaxDte}d (${longDteCal.regimeTag})`,
                        modeEvaluated: 'BUY_LONG',
                        selectedContract: chosen.symbol,
                        maxLossPctEquity: longRisk.maxLossPct,
                        outcome: 'SUBMITTED',
                        reason: longMsg,
                      });
                    } else if (orderRes.error) {
                      lastUnderlyingSkipReason = `Long option rejected: ${orderRes.error}`;
                      actionsLog.push(`Long option rejected ${chosen.symbol}: ${orderRes.error}`);
                    }
                  } else if (!hasDup) {
                    const blockDetail = !longRisk.allowed
                      ? (longRisk.reason || '1% option premium risk cap exceeded')
                      : (proposedLongRisk.reasons.join(' ') || 'portfolio risk limit reached');
                    lastUnderlyingSkipReason = blockDetail;
                    actionsLog.push(`Skipped ${chosen.symbol} long ${longType} (${blockDetail})`);
                  }
                } else {
                  lastUnderlyingSkipReason = lastUnderlyingSkipReason || `No ${longType.toUpperCase()} cleared Delta (0.25–0.70), spread ≤ 20%, and VRP filter`;
                }
              }
            }
          }
        }

        if (!placedForUnderlying) {
          funnelDiagnostics.push({
            ...baseFunnel,
            vrpSpreadPct: lastVrpSpreadPct,
            modeEvaluated: lastStrategyAttempted,
            ...(lastSelectedContract ? { selectedContract: lastSelectedContract } : {}),
            maxLossPctEquity: lastMaxLossPct ?? null,
            outcome: 'SKIPPED',
            reason: lastUnderlyingSkipReason || 'No contract satisfied liquidity, VRP, and 1% risk criteria.',
          });
        }
      }
    }

    if (isMountedRef.current) {
      setCandidateFunnel(funnelDiagnostics);
      setLastFunnelAt(new Date().toISOString());
    }

    const safeNumber = (value: unknown): number | null => {
      if (value === null || value === undefined || value === '') return null;
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    };
    const pickFields = (source: any, fields: string[]) => Object.fromEntries(
      fields.filter((field) => source?.[field] !== undefined).map((field) => [field, source[field]])
    );
    const accountFields = [
      'equity', 'buying_power', 'cash', 'portfolio_value', 'daytrade_count',
      'day_pnl', 'day_pnl_pct', 'options_buying_power', 'options_approved_level',
      'pattern_day_trader', 'status', 'trading_blocked', 'account_blocked',
      'trade_suspended_by_user', 'last_equity', 'currency',
    ];
    const positionFields = [
      'asset_id', 'symbol', 'exchange', 'asset_class', 'avg_entry_price', 'qty',
      'side', 'market_value', 'cost_basis', 'unrealized_pl', 'unrealized_plpc',
      'current_price', 'lastday_price', 'change_today',
    ];
    const orderFields = [
      'id', 'client_order_id', 'symbol', 'asset_class', 'qty', 'filled_qty',
      'filled_avg_price', 'order_class', 'order_type', 'type', 'side',
      'time_in_force', 'limit_price', 'stop_price', 'status', 'extended_hours',
      'submitted_at', 'filled_at', 'expired_at', 'canceled_at', 'failed_at',
      'updated_at', 'estimated_exposure_usd',
    ];
    const decisionNowMs = Date.now();
    const capturedAt = new Date(Date.now()).toISOString();
    const snapshotFallbackNowMs = parityContracts.length === 0 ? decisionNowMs : undefined;
    const browserSnapshot = {
      schemaVersion: 1,
      assetClass: 'OPTION',
      strategyVersion: 'SERVER_OPTION_SHADOW_V3',
      capturedAt,
      config: {
        underlyings: ['SPY', 'QQQ', 'IWM', 'AAPL', 'NVDA', 'MSFT'],
        targetDelta: safeNumber(latestAccount.targetDelta),
        activeMemory: latestAccount.activeMemory ? {
          calibratedMaxDelta: safeNumber(latestAccount.activeMemory.calibratedMaxDelta),
          calibratedProfitTakePct: safeNumber(latestAccount.activeMemory.calibratedProfitTakePct),
          learningIterations: safeNumber(latestAccount.activeMemory.learningIterations) ?? 0,
          lastUpdated: String(latestAccount.activeMemory.lastUpdated || ''),
        } : null,
        minDte: safeNumber(latestAccount.minDte),
        maxOpenPositions: safeNumber(latestAccount.maxOpenPositions),
        profitTakePercent: safeNumber(latestAccount.profitTakePercent),
        tradingWarzStrictFilter: Boolean(latestAccount.tradingWarzStrictFilter),
      },
      brokerSnapshot: {
        configured: Boolean(activeOverview.configured),
        fetchedAt: activeOverview.fetchedAt || null,
        account: pickFields(activeOverview.account, accountFields),
        equityPositions: (activeOverview.equityPositions || []).map((position: any) => pickFields(position, positionFields)),
        positions: (activeOverview.positions || []).map((position: any) => pickFields(position, positionFields)),
        orders: (activeOverview.orders || []).map((order: any) => pickFields(order, orderFields)),
        portfolioHistory: (activeOverview.portfolioHistory || []).map((point: any) => ({
          ...(point?.timestamp !== undefined ? { timestamp: point.timestamp } : {}),
          ...(point?.equity !== undefined ? { equity: point.equity } : {}),
        })),
        orderHistoryComplete: activeOverview.orderHistoryComplete === true,
        portfolioHistoryComplete: activeOverview.portfolioHistoryComplete === true,
        optionPositions: (activeOverview.optionPositions || []).map((position: any) => pickFields(position, positionFields)),
        fillHistoryComplete: activeOverview.fillHistoryComplete === true,
      },
      marketData: {
        provider: 'ALPACA_OPTIONS',
        underlyingProvider: 'YAHOO_FINANCE',
        underlyingInputs: parityUnderlyingInputs,
        underlyingErrors: marketCapture.underlyingErrors,
        feed: 'opra',
        fetchedAt: paritySnapshotsFetchedAt || capturedAt,
        contracts: parityContracts,
        snapshots: paritySnapshots,
        errors: parityScanErrors.sort((a, b) => a.underlying.localeCompare(b.underlying)),
        evaluationTimes: {
          underlyingFetchedAtMs,
          riskNowMs,
          contractEvaluationNowMs,
          ...(snapshotFallbackNowMs !== undefined ? { snapshotFallbackNowMs } : {}),
          decisionNowMs,
        },
      },
      marketHealth: activeHealth?.current ? {
        current: {
          safetyStatus: String(activeHealth.current.safetyStatus || ''),
          allowNewEntries: Boolean(activeHealth.current.allowNewEntries),
        },
      } : null,
    };
    try {
      // JSON round-trip removes undefined values and guarantees the exact payload
      // fingerprinted in the browser is the payload sent to the server.
      const immutableSnapshot = JSON.parse(JSON.stringify(browserSnapshot));
      const inputDigest = await createOptionDecisionInputDigest(immutableSnapshot);
      const browserRun = { status: 'EVALUATED', inputDigest, candidates: parityCandidateEntries };
      setBrowserParityRun(browserRun);
      setBrowserParitySnapshot({
        startedAt: new Date(browserCycleStartedAtMs).toISOString(),
        snapshot: immutableSnapshot,
        run: browserRun,
      });
    } catch {
      const blockedRun = { status: 'BLOCKED', candidates: undefined };
      setBrowserParityRun(blockedRun);
      setBrowserParitySnapshot(null);
    }

    await refreshAlpaca();

    if (!isMountedRef.current) return;
    if (actionsLog.length > 0) {
      setCycleFeedbackMessage(`Alpaca Paper Options Cycle: ${actionsLog.join(' • ')}.`);
    } else if (!fromScheduler) {
      setCycleFeedbackMessage(
        `Alpaca Paper Options Cycle complete: Evaluated ${currentOpenPositions.length} open contract(s) across ${marketCandidates.length} underlyings.`
      );
    }
    } finally {
      releasePortfolioLock();
    }
  };

  // Autonomous Intraday Scheduler (every 60s when autopilot is active and market is OPEN)
  useEffect(() => {
    if (!account.isAutoPilotActive || !isAlpacaConnected) return;

    const runScheduledCycle = async () => {
      if (getMarketSessionStatus() !== 'OPEN') return;
      if (autoCycleInFlightRef.current) return;
      autoCycleInFlightRef.current = true;
      cycleAbortRef.current?.abort();
      const controller = new AbortController();
      cycleAbortRef.current = controller;

      try {
        await executeAlpacaOptionsCycle(controller.signal, true);
      } finally {
        autoCycleInFlightRef.current = false;
      }
    };

    const intervalId = setInterval(runScheduledCycle, 60000);
    return () => {
      clearInterval(intervalId);
      cycleAbortRef.current?.abort();
    };
  }, [account.isAutoPilotActive, isAlpacaConnected]);

  // Active Memory Brain State
  const [isRelearningMemory, setIsRelearningMemory] = useState(false);
  const [memorySearchQuery, setMemorySearchQuery] = useState('');
  const [memoryOutcomeFilter, setMemoryOutcomeFilter] = useState<'ALL' | 'WIN' | 'BREAKEVEN' | 'LOSS'>('ALL');
  const [episodesDisplayLimit, setEpisodesDisplayLimit] = useState<number>(20);

  // Settings Modal State
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [tempDelta, setTempDelta] = useState(account.targetDelta || 0.12);
  const [tempProfitTake, setTempProfitTake] = useState(account.profitTakePercent || 75);
  const [tempMinDte, setTempMinDte] = useState(account.minDte || 5);
  const [tempMaxPositions, setTempMaxPositions] = useState(account.maxOpenPositions || 4);
  const [tempCommission, setTempCommission] = useState(
    resolveOptionsCommissionPerContract(account.commissionPerContract)
  );
  const [tempStrategyMode, setTempStrategyMode] = useState<OptionsBotStrategyMode>(
    account.optionStrategyMode || 'BOTH'
  );
  const [tempStrictFilter, setTempStrictFilter] = useState(account.tradingWarzStrictFilter ?? true);
  const [tempUseDynamicDte, setTempUseDynamicDte] = useState(account.useDynamicDteCalibration ?? true);

  // Manual Close Modal State
  const [positionToClose, setPositionToClose] = useState<OptionsPosition | null>(null);
  const [closeReason, setCloseReason] = useState<string>('Manual Alpaca Paper Buy-to-Close');

  const stats: OptionsPortfolioStats = useMemo(
    () => calculateOptionsStats(liveOptionsAccount),
    [liveOptionsAccount]
  );
  const marketSession = useMemo(() => getMarketSessionStatus(), [currentTime]);
  const liveDteCalibration = useMemo(() => {
    const vixSpot = marketHealth?.current.vix ?? null;
    const vixPct = computeVixHistoricalPercentile(vixSpot);
    const vrpRegime =
      vixPct !== null && vixPct >= 70 ? 'VRP_RICH' : vixPct !== null && vixPct < 35 ? 'VRP_CHEAP' : 'VRP_FAIR';
    const strategyIntent =
      account.optionStrategyMode === 'BUY_LONG'
        ? 'LONG_DIRECTIONAL'
        : account.optionStrategyMode === 'SELL_PUT'
        ? 'SHORT_PUT'
        : 'CREDIT_SPREAD';
    return calibrateTargetDteFromVolatility({
      baseMinDte: account.minDte || 5,
      strategyIntent,
      vixSpot,
      vrpAssessment:
        vixPct !== null
          ? {
              vrpRegime,
              vrpSpreadPct: null,
              vixHistoricalPercentile: vixPct,
              vrpHistoricalPercentile: null,
            }
          : null,
    });
  }, [account.minDte, account.optionStrategyMode, marketHealth?.current.vix]);

  // Automatic Continual Learning sync whenever live closed Alpaca option trades update
  const lastAutoRelearnSigRef = useRef<string>('');
  useEffect(() => {
    const history = liveOptionsAccount.tradeHistory || [];
    if (history.length === 0) return;
    const latestId = history[0]?.id ?? '';
    const sig = `${history.length}|${latestId}|${marketHealth?.asOf ?? ''}`;
    if (lastAutoRelearnSigRef.current === sig) return;
    if (
      accountRef.current.activeMemory.episodes.length === history.length &&
      accountRef.current.activeMemory.episodes[0]?.contract === history[0]?.contract &&
      lastAutoRelearnSigRef.current !== ''
    ) {
      lastAutoRelearnSigRef.current = sig;
      return;
    }
    lastAutoRelearnSigRef.current = sig;
    const updated = relearnOptionsMemoryFromHistory(
      {
        ...accountRef.current,
        tradeHistory: history,
        legacyHistory: [],
      },
      marketHealthRef.current,
    );
    setAccount(updated);
  }, [liveOptionsAccount.tradeHistory, marketHealth?.asOf]);

  // Combine active open positions and closed Alpaca trade history for Options Trade Journal
  const combinedActiveJournal = useMemo(() => {
    const openRecords: OptionsTradeRecord[] = (liveOptionsAccount.positions || []).map((pos) => ({
      id: pos.id,
      date: pos.entryDate,
      ticker: pos.ticker,
      boughtSold: pos.boughtSold || 'Sold',
      contract: pos.contract,
      strike: pos.strike,
      optionType: pos.optionType || 'PUT',
      expiration: pos.expirationLabel || pos.expirationDateStr,
      expirationDateStr: pos.expirationDateStr,
      profitDollars: pos.unrealizedPnL,
      profitPercent: pos.unrealizedPnLPercent,
      status: 'Open',
      outcomeReason: 'Active Open Position' as any,
      underlyingPriceAtEntry: pos.underlyingPriceAtEntry,
      strikeDistancePercent: pos.strikeDistancePercent,
      delta: pos.delta,
      thetaPerDay: pos.dailyTheta,
      greeksAvailable: pos.greeksAvailable,
      underlyingReferenceAvailable: pos.underlyingReferenceAvailable,
      tradingWarzPattern: pos.tradingWarzPattern as any,
      goldenZoneSupportLevel: pos.goldenZoneSupportLevel,
      whyOpenedThesis: pos.whyOpenedThesis,
      session: pos.executionSession || 'REGULAR',
    }));
    const seen = new Set<string>();
    return [...openRecords, ...(liveOptionsAccount.tradeHistory || [])].map((rec, idx) => {
      const baseId = rec.id || `opt-journal-${idx + 1}`;
      if (!seen.has(baseId)) {
        seen.add(baseId);
        return rec.id === baseId ? rec : { ...rec, id: baseId };
      }
      let uniqueId = `${baseId}-row-${idx + 1}`;
      while (seen.has(uniqueId)) {
        uniqueId = `${uniqueId}-x`;
      }
      seen.add(uniqueId);
      return { ...rec, id: uniqueId };
    });
  }, [liveOptionsAccount.positions, liveOptionsAccount.tradeHistory]);

  // Filter Alpaca Paper options trade history records
  const filteredHistory = useMemo(() => {
    return combinedActiveJournal.filter((t) => {
      if (statusFilter === 'OPEN' && t.status !== 'Open') return false;
      if (statusFilter === 'EXPIRED' && t.outcomeReason !== 'Expired Worthless') return false;
      if (statusFilter === 'EARLY_TP' && t.outcomeReason !== 'Early Take-Profit') return false;
      if (statusFilter === 'BREAKEVEN' && t.outcomeReason !== 'Break Even') return false;

      if (sessionFilter !== 'ALL') {
        const tradeSession = t.session || 'REGULAR';
        if (sessionFilter === '24/7' && tradeSession !== '24/7') return false;
        if (sessionFilter === 'REGULAR' && tradeSession !== 'REGULAR') return false;
        if (sessionFilter === 'PREMARKET' && tradeSession !== 'PREMARKET') return false;
        if (sessionFilter === 'AFTERHOURS' && tradeSession !== 'AFTERHOURS') return false;
      }

      if (yearFilter !== 'ALL' && !t.date.startsWith(yearFilter)) return false;
      if (tickerFilter !== 'ALL' && t.ticker !== tickerFilter) return false;

      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const match =
          t.contract.toLowerCase().includes(q) ||
          t.ticker.toLowerCase().includes(q) ||
          String(t.strike).includes(q) ||
          (t.tradingWarzPattern && t.tradingWarzPattern.toLowerCase().includes(q)) ||
          t.whyOpenedThesis.toLowerCase().includes(q);
        if (!match) return false;
      }

      return true;
    });
  }, [combinedActiveJournal, statusFilter, sessionFilter, yearFilter, tickerFilter, searchQuery]);

  // Filter episodes for Brain tab
  const filteredEpisodes = useMemo(() => {
    const list = account.activeMemory.episodes || [];
    return list.filter((ep) => {
      if (memoryOutcomeFilter !== 'ALL' && ep.outcome !== memoryOutcomeFilter) {
        return false;
      }
      if (memorySearchQuery.trim()) {
        const q = memorySearchQuery.toLowerCase();
        const match =
          ep.contract.toLowerCase().includes(q) ||
          ep.tradingWarzPattern.toLowerCase().includes(q) ||
          ep.reflectionCritique.toLowerCase().includes(q) ||
          ep.learnedRule.toLowerCase().includes(q);
        if (!match) return false;
      }
      return true;
    });
  }, [account.activeMemory.episodes, memoryOutcomeFilter, memorySearchQuery]);

  const displayedEpisodes = useMemo(() => {
    if (episodesDisplayLimit === 0) return filteredEpisodes;
    return filteredEpisodes.slice(0, episodesDisplayLimit);
  }, [filteredEpisodes, episodesDisplayLimit]);

  const toggleRowExpand = (id: string) => {
    setExpandedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleExpandAll = () => {
    setExpandedRowIds(new Set(filteredHistory.map((t) => t.id)));
  };

  const handleCollapseAll = () => {
    setExpandedRowIds(new Set());
  };

  // Run autonomous Alpaca Paper options cycle
  const handleRunOptionsCycle = async () => {
    if (!isAlpacaConnected) {
      setCycleFeedbackMessage(
        'Alpaca Paper is not configured. Set APCA_API_KEY_ID and APCA_API_SECRET_KEY in server .env to execute Paper options orders.'
      );
      return;
    }
    setIsCycleRunning(true);
    setOptionParityReport(null);
    setCycleFeedbackMessage('Scanning Alpaca Paper OCC option contracts (SPY, QQQ, IWM, AAPL, NVDA, MSFT) & TradingWarz Golden Zones...');

    try {
      await executeAlpacaOptionsCycle(undefined, false);
    } catch {
      setCycleFeedbackMessage('Cycle aborted: unable to reach Alpaca Paper options API.');
    } finally {
      setIsCycleRunning(false);
    }
  };

  // Persist current OPTION strategy settings and request a read-only server-side shadow evaluation.
  const handleRunServerShadow = async () => {
    if (!isAlpacaConnected || isServerShadowRunning) return;
    setIsServerShadowRunning(true);
    setServerShadowError(null);
    try {
      await auth.authStateReady();
      const user = auth.currentUser;
      if (!user) throw new Error('Sign in with an authorized account to run the OPTION server shadow cycle.');
      const headers = buildFirebaseAuthHeaders(await user.getIdToken(), {
        'Content-Type': 'application/json',
      });
      const portfolio = {
        targetDelta: Number(account.targetDelta),
        profitTakePercent: Number(account.profitTakePercent),
        minDte: Number(account.minDte),
        maxOpenPositions: Number(account.maxOpenPositions),
        tradingWarzStrictFilter: Boolean(account.tradingWarzStrictFilter),
        activeMemory: {
          calibratedMaxDelta: Number(account.activeMemory.calibratedMaxDelta),
          calibratedProfitTakePct: Number(account.activeMemory.calibratedProfitTakePct),
          learningIterations: Number(account.activeMemory.learningIterations || 0),
          lastUpdated: String(account.activeMemory.lastUpdated || ''),
        },
        symbols: ['SPY', 'QQQ', 'IWM', 'AAPL', 'NVDA', 'MSFT'],
      };
      const stored = await fetchJsonSafe<{ state?: { version?: number } }>(
        '/api/alpaca/bot/portfolio/OPTION',
        { headers }
      );
      if (!stored.ok || !Number.isInteger(stored.data?.state?.version)) {
        const msg = stored.isHtmlFallback
          ? `${stored.error || 'Endpoint returned HTML instead of JSON.'} Reîncarcă previzualizarea dacă serverul tocmai a repornit.`
          : (stored.error || 'Unable to load the persisted OPTION portfolio version.');
        throw new Error(msg);
      }
      const saved = await fetchJsonSafe<{ state?: { version?: number } }>(
        '/api/alpaca/bot/portfolio/OPTION',
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            expectedVersion: stored.data!.state!.version,
            portfolio,
          }),
          retryOnHtml: false,
        }
      );
      if (!saved.ok) throw new Error(saved.error || 'Unable to persist OPTION shadow settings.');
      const shadow = await fetchJsonSafe<{ cycle?: { status?: string; value?: { result?: any } } }>(
        '/api/alpaca/bot/cycles/OPTION/shadow',
        { method: 'POST', headers, retryOnHtml: false }
      );
      if (!shadow.ok) throw new Error(shadow.error || 'OPTION server shadow evaluation failed.');
      const result = shadow.data?.cycle?.value?.result || null;
      setServerShadowResult(result);
      if (!browserParitySnapshot) {
        setOptionParityReport(compareOptionDecisionParity(
          browserParityRun || { status: 'NOT_RUN' },
          { status: 'BLOCKED' },
        ));
      } else {
        const parity = await fetchJsonSafe<{
          inputDigest?: string;
          result?: { status?: string; decisions?: { candidateEntries?: any[] } };
        }>(
          '/api/alpaca/bot/cycles/OPTION/parity',
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              startedAt: browserParitySnapshot.startedAt,
              snapshot: browserParitySnapshot.snapshot,
            }),
            retryOnHtml: false,
          }
        );
        if (!parity.ok || !parity.data?.result) {
          setOptionParityReport(compareOptionDecisionParity(
            browserParitySnapshot.run,
            { status: 'BLOCKED' },
          ));
        } else {
          setOptionParityReport(compareOptionDecisionParity(
            browserParitySnapshot.run,
            {
              status: parity.data.result.status,
              inputDigest: parity.data.inputDigest,
              candidates: parity.data.result.decisions?.candidateEntries,
            },
          ));
        }
      }
      setCycleFeedbackMessage(
        result?.status === 'BLOCKED'
          ? `OPTION server shadow blocked: ${result.reason || 'safety gate'}.`
          : `OPTION server shadow completed: ${result?.decisions?.candidateEntries?.length || 0} candidate(s), read-only.`
      );
    } catch (error) {
      setServerShadowError(error instanceof Error ? error.message : 'OPTION server shadow evaluation failed.');
    } finally {
      setIsServerShadowRunning(false);
    }
  };

  // Toggle Bot Pause
  const handleToggleAutoPilot = () => {
    const updated = {
      ...account,
      isAutoPilotActive: !account.isAutoPilotActive,
      lastUpdated: new Date().toISOString(),
    };
    setAccount(updated);
    saveOptionsPortfolio(updated);
  };

  // Export CSV
  const handleExportCSV = () => {
    const csv = exportOptionsLogsToCSV(liveOptionsAccount);
    downloadCSV(csv, `alpaca_paper_options_${new Date().toISOString().slice(0, 10)}.csv`);
    setExportToast(`Exported ${liveOptionsAccount.tradeHistory.length} Alpaca Paper option trade record(s).`);
    setTimeout(() => setExportToast(null), 4000);
  };

  // Relearn / Resynthesize Active Memory from Alpaca Paper History
  const handleRelearnFromHistory = () => {
    setIsRelearningMemory(true);
    setCycleFeedbackMessage('Synthesizing reflection memory & Market Regime attribution from recorded Alpaca Paper closed options trades...');
    setTimeout(() => {
      const updated = relearnOptionsMemoryFromHistory(
        {
          ...account,
          tradeHistory: liveOptionsAccount.tradeHistory,
          legacyHistory: [],
        },
        marketHealthRef.current
      );
      setAccount(updated);
      setIsRelearningMemory(false);
      setCycleFeedbackMessage(`Synthesized ${updated.activeMemory.episodes.length} trade episode(s) + Regime Matrix. Calibrated Max Delta: ≤ ${updated.activeMemory.calibratedMaxDelta}Δ`);
      setTimeout(() => setCycleFeedbackMessage(null), 4500);
    }, 300);
  };

  // Export Memory JSON
  const handleExportMemoryJSON = () => {
    const jsonStr = exportOptionsMemoryJSON(account.activeMemory);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `alpaca_options_memory_brain_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setExportToast(`Downloaded active memory bank (${account.activeMemory.episodes.length} episodes)!`);
    setTimeout(() => setExportToast(null), 3000);
  };

  // Save Settings Modal
  const handleSaveSettings = (e: React.FormEvent) => {
    e.preventDefault();
    // An emptied or invalid field keeps the configured rate instead of saving
    // 0, which would silently mean a commission-free broker.
    const commissionPerContract = resolveOptionsCommissionPerContract(
      tempCommission,
      account.commissionPerContract
    );
    const updated: OptionsPortfolioAccount = {
      ...account,
      targetDelta: Number(tempDelta),
      profitTakePercent: Number(tempProfitTake),
      minDte: Number(tempMinDte),
      maxOpenPositions: Number(tempMaxPositions),
      optionStrategyMode: tempStrategyMode,
      commissionPerContract,
      tradingWarzStrictFilter: tempStrictFilter,
      useDynamicDteCalibration: tempUseDynamicDte,
      lastUpdated: new Date().toISOString(),
    };
    setAccount(updated);
    setTempCommission(commissionPerContract);
    saveOptionsPortfolio(updated);
    setShowSettingsModal(false);
    setCycleFeedbackMessage('Options Risk & Strike Selection Parameters saved.');
    setTimeout(() => setCycleFeedbackMessage(null), 4000);
  };

  // Manual Close via Alpaca Paper API
  const handleConfirmManualClose = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!positionToClose) return;
    const contractSymbol = positionToClose.contract;
    setPositionToClose(null);
    await cancelWorkingOrdersForContract({
      symbol: contractSymbol,
      openOrders: overviewRef.current?.orders || [],
      cancelOrder,
    });
    const res = await closePosition(contractSymbol, { cancelOrders: true });
    if (res.ok) {
      setCycleFeedbackMessage(`Submitted Alpaca Paper close for ${contractSymbol}. Real fills synced to Local Trade Journal.`);
    } else {
      setCycleFeedbackMessage(`Alpaca Paper close rejected for ${contractSymbol}: ${res.error}`);
    }
    setTimeout(() => setCycleFeedbackMessage(null), 5000);
  };

  return (
    <div className="space-y-6">
      {/* PERSISTENT ALPACA PAPER OPTIONS HUD */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-5 shadow-xl relative overflow-hidden">
        <div className="absolute top-0 right-0 w-96 h-96 bg-emerald-500/5 rounded-full blur-3xl pointer-events-none" />
        
        {/* Top Header Row */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-4 border-b border-zinc-800">
          <div>
            <div className="flex items-center space-x-2 flex-wrap gap-y-1">
              <span className="inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded text-xs font-semibold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                <Flame className="w-3.5 h-3.5 text-emerald-400" />
                <span>Options Auto-Bot &bull; Alpaca Paper</span>
              </span>
              <span
                className={`inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded text-xs font-mono font-semibold border ${
                  isAlpacaConnected
                    ? 'bg-emerald-950/60 text-emerald-400 border-emerald-500/30'
                    : 'bg-amber-950/50 text-amber-300 border-amber-500/30'
                }`}
              >
                <span className={`w-2 h-2 rounded-full ${isAlpacaConnected ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'}`}></span>
                <span>
                  {alpacaLoading
                    ? 'Connecting Alpaca Paper...'
                    : isAlpacaConnected
                    ? `ALPACA PAPER CONNECTED · Options Lvl ${overview?.account?.options_approved_level ?? 0}`
                    : 'ALPACA PAPER DISCONNECTED'}
                </span>
              </span>
              <span className="inline-flex items-center space-x-1.5 px-2 py-0.5 rounded text-xs font-semibold bg-zinc-800 text-zinc-300 border border-zinc-700 font-mono">
                <span>{getBucharestTimeFormatted(currentTime)} EET</span>
              </span>
              <span className="text-xs text-zinc-400">
                • {account.isAutoPilotActive ? 'Auto-Pilot ACTIVE' : 'Auto-Pilot PAUSED'}
                {lastSyncSummary ? ` • Journal synced (${lastSyncSummary.totalAlpacaEntries})` : ''}
              </span>
              {marketHealth && (
                <span
                  data-testid="options-market-health-guard"
                  className={`inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded text-xs font-mono font-semibold border ${
                    marketHealth.current.safetyStatus === 'SAFE_RISK_ON'
                      ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                      : marketHealth.current.safetyStatus === 'CAUTIOUS'
                      ? 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                      : 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                  }`}
                >
                  <span>
                    Market Guard: {marketHealth.current.score}/100 ({marketHealth.current.label}) · VIX{' '}
                    {marketHealth.current.vix !== null ? marketHealth.current.vix.toFixed(1) : '—'} · 1M Net{' '}
                    {marketHealth.current.netVolume1MBillions < 0
                      ? `-$${Math.abs(marketHealth.current.netVolume1MBillions).toFixed(1)}B`
                      : `+$${marketHealth.current.netVolume1MBillions.toFixed(1)}B`}{' '}
                    ·{' '}
                    {marketHealth.current.allowNewEntries
                      ? marketHealth.current.safetyStatus === 'CAUTIOUS'
                        ? 'A+ ONLY'
                        : 'SAFE'
                      : 'HALTED'}
                  </span>
                </span>
              )}
              {marketHealth?.structuralContext?.spy && (
                <span
                  data-testid="options-structural-guard"
                  className={`inline-flex items-center px-2.5 py-0.5 rounded text-xs font-mono font-semibold border ${
                    marketHealth.structuralContext.spy.regime === 'IN_VOLUME_GAP'
                      ? 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                      : marketHealth.structuralContext.spy.regime === 'AT_INSTITUTIONAL_BUY_ZONE'
                        ? 'bg-sky-500/10 text-sky-300 border-sky-500/30'
                        : 'bg-zinc-800 text-zinc-300 border-zinc-700'
                  }`}
                >
                  Put Floor Anchor: {marketHealth.structuralContext.spy.recommendedPutFloor
                    ? `$${marketHealth.structuralContext.spy.recommendedPutFloor.toFixed(0)} (${marketHealth.structuralContext.spy.regime.replace(/_/g, ' ')})`
                    : marketHealth.structuralContext.spy.regime.replace(/_/g, ' ')}
                </span>
              )}
              <span
                data-testid="options-dynamic-dte-badge"
                title={liveDteCalibration.rationale}
                className={`inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded text-xs font-mono font-semibold border ${
                  account.useDynamicDteCalibration !== false
                    ? 'bg-cyan-500/10 text-cyan-300 border-cyan-500/30'
                    : 'bg-zinc-800 text-zinc-300 border-zinc-700'
                }`}
              >
                <Clock className="w-3 h-3" />
                <span>
                  {account.useDynamicDteCalibration !== false
                    ? `Dynamic DTE: ${liveDteCalibration.minDte}–${liveDteCalibration.maxDte}d (${
                        liveDteCalibration.ivRankPct !== null ? `IVR ${liveDteCalibration.ivRankPct.toFixed(0)}%` : liveDteCalibration.regimeTag
                      })`
                    : `Fixed DTE: ${account.minDte}–${account.minDte + 14}d`}
                </span>
              </span>
              {promotedLiveConfig && (
                <span
                  data-testid="options-promoted-live-profile-badge"
                  className="inline-flex items-center px-2.5 py-0.5 rounded text-xs font-mono font-semibold bg-indigo-500/15 text-indigo-300 border border-indigo-500/30"
                >
                  DSR Promoted: {promotedLiveConfig.symbol} (Min Score {promotedLiveConfig.minQualityScore}% · DSR {promotedLiveConfig.deflatedSharpePct.toFixed(0)}%)
                </span>
              )}
            </div>
            <div className="mt-2 flex items-baseline space-x-3">
              <span className="text-3xl font-extrabold text-white font-mono tracking-tight">
                {isAlpacaConnected
                  ? `$${(overview?.account?.options_buying_power ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                  : '—'}
              </span>
              <span className="text-sm font-semibold text-emerald-400 font-mono">
                {isAlpacaConnected
                  ? `Options Buying Power • ${stats.totalRealizedIncome >= 0 ? '+' : ''}$${stats.totalRealizedIncome.toFixed(2)} Realized`
                  : 'Configure Alpaca Paper keys in server .env'}
              </span>
            </div>
            <p className="text-xs text-zinc-400 mt-1 max-w-2xl">
              Harvests theta decay on Alpaca Paper OCC Equity/ETF Out-of-the-Money Puts (SPY, QQQ, IWM, AAPL, NVDA, MSFT at 0.08 - 0.14 Delta) anchored beneath the TradingWarz 61.8% Golden Zone.
            </p>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handleRunOptionsCycle}
              disabled={isCycleRunning || !isAlpacaConnected}
              className={`flex items-center space-x-2 px-4 py-2 rounded-lg text-xs font-bold transition-all shadow-lg ${
                isCycleRunning
                  ? 'bg-emerald-600/50 text-white cursor-wait'
                  : 'bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white shadow-emerald-500/20'
              }`}
            >
              <Zap className={`w-4 h-4 ${isCycleRunning ? 'animate-spin' : ''}`} />
              <span>{isCycleRunning ? 'Routing Options...' : 'Run Options Auto-Pilot Cycle'}</span>
            </button>

            <button
              onClick={handleRunServerShadow}
              disabled={isServerShadowRunning || !isAlpacaConnected}
              data-testid="option-server-shadow-button"
              className="flex items-center space-x-2 px-3 py-2 rounded-lg text-xs font-bold bg-sky-700 hover:bg-sky-600 disabled:opacity-50 text-white border border-sky-500/40 transition-colors"
              title="Persist OPTION settings and run a server-side, read-only shadow evaluation"
            >
              <Activity className={`w-3.5 h-3.5 ${isServerShadowRunning ? 'animate-pulse' : ''}`} />
              <span>{isServerShadowRunning ? 'Evaluating Shadow...' : 'Run Server Shadow'}</span>
            </button>

            <button
              onClick={() => refreshAlpaca()}
              className="flex items-center space-x-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700 transition-colors"
              title="Refresh Alpaca Paper OCC positions, orders, and sync to Trade Journal"
            >
              <RefreshCw className="w-3.5 h-3.5 text-sky-400" />
              <span>Refresh Alpaca</span>
            </button>

            <button
              onClick={handleToggleAutoPilot}
              className="flex items-center space-x-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700 transition-colors"
            >
              {account.isAutoPilotActive ? (
                <>
                  <Pause className="w-3.5 h-3.5 text-amber-400" />
                  <span>Pause Bot</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Resume Bot</span>
                </>
              )}
            </button>

            <button
              onClick={handleExportCSV}
              className="flex items-center space-x-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700 transition-colors"
              title="Export Alpaca Paper options execution records to CSV"
            >
              <Download className="w-3.5 h-3.5 text-blue-400" />
              <span>Export CSV</span>
            </button>

            <button
              onClick={() => {
                setTempDelta(account.targetDelta || 0.12);
                setTempProfitTake(account.profitTakePercent || 75);
                setTempMinDte(account.minDte || 5);
                setTempMaxPositions(account.maxOpenPositions || 4);
                setTempCommission(resolveOptionsCommissionPerContract(account.commissionPerContract));
                setTempStrategyMode(account.optionStrategyMode || 'BOTH');
                setTempStrictFilter(account.tradingWarzStrictFilter ?? true);
                setTempUseDynamicDte(account.useDynamicDteCalibration ?? true);
                setShowSettingsModal(true);
              }}
              data-testid="options-controls-btn"
              className="flex items-center space-x-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700 transition-colors"
            >
              <Sliders className="w-3.5 h-3.5 text-purple-400" />
              <span>Controls</span>
            </button>
          </div>
        </div>

        {!alpacaLoading && !isAlpacaConnected && (
          <div
            data-testid="alpaca-options-config-banner"
            className="mt-3 p-3.5 bg-amber-950/40 border border-amber-500/30 rounded-xl text-xs text-amber-200 flex items-start space-x-2.5"
          >
            <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold text-amber-300">Alpaca Paper Account Required</div>
              <p className="text-amber-200/80 mt-0.5">
                {overview?.message || alpacaError || 'Configure APCA_API_KEY_ID, APCA_API_SECRET_KEY, and APCA_API_BASE_URL=https://paper-api.alpaca.markets in server .env to enable Paper OCC options routing and live history sync.'}
              </p>
              {auth.currentUser?.uid && (
                <p className="text-[11px] font-mono text-amber-300/90 mt-1.5">
                  Firebase UID (for ALPACA_ALLOWED_UIDS): {auth.currentUser.uid}
                </p>
              )}
            </div>
          </div>
        )}

        {/* Live Feedback Notification Banner */}
        {cycleFeedbackMessage && (
          <div className="mt-3 p-2.5 rounded-lg bg-emerald-950/60 border border-emerald-500/40 text-emerald-300 text-xs flex items-center space-x-2 animate-fadeIn">
            <Sparkles className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{cycleFeedbackMessage}</span>
          </div>
        )}

        {serverShadowError && (
          <div data-testid="option-server-shadow-error" className="mt-3 p-3 rounded-lg bg-rose-950/50 border border-rose-500/40 text-rose-200 text-xs">
            OPTION server shadow error: {serverShadowError}
          </div>
        )}

        {serverShadowResult && (
          <div data-testid="option-server-shadow-result" className="mt-3 p-3.5 rounded-xl bg-sky-950/30 border border-sky-500/30 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-sky-200">Server-Side OPTION Shadow · Read Only</div>
              <div className="text-[10px] font-mono text-sky-300">
                {serverShadowResult.status} · {serverShadowResult.marketData?.feed || 'OPRA'}
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div><span className="text-zinc-400">Contracts scanned</span><div className="text-white font-mono">{serverShadowResult.scan?.contractsEvaluated ?? 0}</div></div>
              <div><span className="text-zinc-400">Usable candidates</span><div className="text-white font-mono">{serverShadowResult.scan?.usableCandidates ?? 0}</div></div>
              <div><span className="text-zinc-400">Portfolio risk</span><div className="text-white font-mono">{serverShadowResult.risk?.status || '—'}</div></div>
              <div><span className="text-zinc-400">Orders submitted</span><div className="text-emerald-300 font-mono">{serverShadowResult.execution?.ordersSubmitted ?? 0}</div></div>
            </div>
            {Array.isArray(serverShadowResult.decisions?.candidateEntries) && serverShadowResult.decisions.candidateEntries.length > 0 && (
              <div className="space-y-1">
                {serverShadowResult.decisions.candidateEntries.map((candidate: any) => (
                  <div key={candidate.symbol} className="flex flex-wrap justify-between gap-2 text-[11px] text-zinc-200 border-t border-sky-500/15 pt-1.5">
                    <span className="font-mono">{candidate.symbol} · ${candidate.strike}P · {candidate.dte} DTE</span>
                    <span className="font-mono">Δ {Number(candidate.observedDelta).toFixed(2)} · NBBO ${candidate.bid} / ${candidate.ask}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="text-[10px] text-zinc-400">Shadow proposals only. No orders, cancellations, or position changes were sent to Alpaca.</div>
            {optionParityReport && (
              <div data-testid="option-decision-parity-report" className="mt-2 rounded-lg border border-zinc-700 bg-zinc-900/70 p-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2 text-[11px] font-bold text-zinc-200">
                  <span>Browser / Server Decision Parity</span>
                  <span className={optionParityReport.status === 'MATCH' ? 'text-emerald-300' : optionParityReport.status === 'MISMATCH' ? 'text-rose-300' : 'text-amber-300'}>{optionParityReport.status}</span>
                </div>
                <div className="text-[10px] text-zinc-400">{optionParityReport.reason} · inputs equivalent: {optionParityReport.inputsEquivalent ? 'yes' : 'no'}</div>
                <div className="text-[10px] text-zinc-500">Browser candidates: {optionParityReport.browserCandidateCount} · Server candidates: {optionParityReport.serverCandidateCount}</div>
                {optionParityReport.status === 'INCOMPARABLE' && (
                  <div className="text-[10px] text-amber-200/80">The server re-evaluates the exact immutable browser-captured snapshot using the deterministic OPTION shadow engine. MATCH means candidate identity parity on identical inputs; MISMATCH means the strategy evaluators selected different candidates.</div>
                )}
              </div>
            )}
          </div>
        )}

        {exportToast && (
          <div className="mt-3 p-2.5 rounded-lg bg-blue-950/60 border border-blue-500/40 text-blue-300 text-xs flex items-center space-x-2 animate-fadeIn">
            <CheckCircle2 className="w-4 h-4 text-blue-400 shrink-0" />
            <span>{exportToast}</span>
          </div>
        )}

        {/* HUD Metrics Cards Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 mt-4">
          <div className="bg-zinc-950/60 border border-zinc-800 rounded-lg p-3">
            <div className="text-[11px] text-zinc-400 uppercase font-semibold">Total Realized Income</div>
            <div className="text-xl font-bold text-emerald-400 mt-1">
              ${stats.totalRealizedIncome.toLocaleString('en-US', { minimumFractionDigits: 2 })}
            </div>
            <div className="text-[10px] text-zinc-400 mt-0.5">
              2026: ${stats.income2026.toLocaleString()} | 2025: ${stats.income2025.toLocaleString()}
            </div>
          </div>

          <div className="bg-zinc-950/60 border border-zinc-800 rounded-lg p-3">
            <div className="text-[11px] text-zinc-400 uppercase font-semibold">Win Rate</div>
            <div className="text-xl font-bold text-emerald-400 mt-1">{stats.winRatePercent}%</div>
            <div className="text-[10px] text-zinc-400 mt-0.5">
              {stats.totalTradesCount > 0
                ? `${stats.winningTradesCount} Wins / ${stats.losingTradesCount} Losses / ${stats.breakEvenTradesCount} BE`
                : '0 Active Closed Trades'}
            </div>
          </div>

          <div className="bg-zinc-950/60 border border-zinc-800 rounded-lg p-3">
            <div className="text-[11px] text-zinc-400 uppercase font-semibold">Daily Theta Burn (Θ)</div>
            <div className="text-xl font-bold text-purple-400 mt-1">
              {stats.dailyThetaAvailable ? `+${stats.dailyThetaIncome.toFixed(2)}/day` : 'N/A — OPRA Greeks unavailable'}
            </div>
            <div className="text-[10px] text-zinc-400 mt-0.5">Active Time Decay Accrual</div>
          </div>

          <div className="bg-zinc-950/60 border border-zinc-800 rounded-lg p-3">
            <div className="text-[11px] text-zinc-400 uppercase font-semibold">Profit Factor</div>
            <div className="text-xl font-bold text-white mt-1">{stats.profitFactor}x</div>
            <div className="text-[10px] text-emerald-400 mt-0.5">
              {stats.totalTradesCount === 0
                ? 'No Closed Trades'
                : stats.profitFactor >= 2
                ? 'Strong Asymmetry'
                : 'Active Ratio'}
            </div>
          </div>

          <div className="bg-zinc-950/60 border border-zinc-800 rounded-lg p-3">
            <div className="text-[11px] text-zinc-400 uppercase font-semibold">Total Trades</div>
            <div className="text-xl font-bold text-white mt-1">{stats.totalTradesCount}</div>
            <div className="text-[10px] text-zinc-400 mt-0.5">
              {stats.openPositionsCount} Open Contract{stats.openPositionsCount === 1 ? '' : 's'}
            </div>
          </div>

          <div className="bg-zinc-950/60 border border-zinc-800 rounded-lg p-3">
            <div className="text-[11px] text-zinc-400 uppercase font-semibold">Avg Win / Trade</div>
            <div className="text-xl font-bold text-emerald-400 mt-1">+${stats.averageWin.toFixed(2)}</div>
            <div className="text-[10px] text-zinc-400 mt-0.5">Avg Loss: -${stats.averageLoss.toFixed(2)}</div>
          </div>
        </div>
      </div>

      {/* Server Execution Gate & Manual Option/Stock Order Ticket */}
      <TradingControlBar highlightBot="OPTION" isAlpacaConnected={isAlpacaConnected} />
      <ManualOrderTicket
        defaultAssetType="OPTION"
        isAlpacaConnected={isAlpacaConnected}
        accountEquity={overview?.account?.equity ?? 0}
        buyingPower={overview?.account?.buying_power ?? 0}
        optionsBuyingPower={overview?.account?.options_buying_power ?? 0}
        optionsApprovedLevel={overview?.account?.options_approved_level ?? 0}
        submitOrder={submitOrder}
      />

      {/* STRATEGY LOGIC BANNER (Rules enforced by Alpaca Paper Options & TradingWarz) */}
      <div className="bg-zinc-900/80 border border-zinc-800 rounded-xl p-4">
        <div className="flex items-center space-x-2 text-xs font-bold text-zinc-300 uppercase tracking-wider mb-2">
          <ShieldCheck className="w-4 h-4 text-emerald-400" />
          <span>Core Options Harvesting Principles & TradingWarz Confluence:</span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <div className="bg-zinc-950/50 p-3 rounded-lg border border-zinc-800/80">
            <span className="font-semibold text-emerald-400">1. Defined-Risk Spreads &amp; Delta Selection:</span>
            <p className="text-zinc-400 mt-1">
              Routes multi-leg <strong>Bull Put / Bear Call Vertical Credit Spreads</strong> (max loss capped ≤ <strong>1% equity</strong>) on high-priced symbols (SPY, QQQ, NVDA, AAPL, MSFT) and OTM Short Puts at 0.08–0.16 Delta.
            </p>
          </div>
          <div className="bg-zinc-950/50 p-3 rounded-lg border border-zinc-800/80">
            <span className="font-semibold text-indigo-400">2. Dynamic DTE &amp; TradingWarz Golden Zone:</span>
            <p className="text-zinc-400 mt-1">
              Calibrates target DTE dynamically from live IV Rank &amp; VRP ({liveDteCalibration.label}) while anchoring short strikes beyond the <strong>61.8% Fib Golden Zone</strong> and Mother Bar compression.
            </p>
          </div>
          <div className="bg-zinc-950/50 p-3 rounded-lg border border-zinc-800/80">
            <span className="font-semibold text-amber-400">3. 70-85% Early TP & Breakeven Defense:</span>
            <p className="text-zinc-400 mt-1">
              Captures <strong>65% to 85% of total premium early</strong> via Alpaca Buy-to-Close rather than enduring weekend gamma tail risk.
            </p>
          </div>
        </div>
      </div>

      {/* LIVE SIGNAL & CANDIDATE FUNNEL DIAGNOSTICS */}
      <div
        data-testid="options-candidate-funnel"
        className="bg-zinc-900/85 border border-zinc-800 rounded-xl p-4 space-y-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <div className="flex items-center space-x-2 text-xs font-bold uppercase tracking-wider text-zinc-200">
              <Search className="w-4 h-4 text-cyan-400" />
              <span>Live Signal &amp; Candidate Funnel (SPY · QQQ · IWM · AAPL · NVDA · MSFT)</span>
            </div>
            <p className="text-[11px] text-zinc-400 mt-0.5">
              Polls every 60s when Auto-Pilot ACTIVE + NYSE OPEN + Option Bot ARMED · Mode:{' '}
              <span className="font-mono text-zinc-200">{account.optionStrategyMode || 'BOTH'}</span> ·{' '}
              <span className="font-mono text-cyan-300">{liveDteCalibration.label}</span>
            </p>
          </div>
          <div className="text-[11px] font-mono text-zinc-400">
            {lastFunnelAt
              ? `Last scan: ${new Date(lastFunnelAt).toLocaleTimeString()} · ${candidateFunnel.filter((f) => f.outcome === 'SUBMITTED').length} submitted / ${candidateFunnel.length} evaluated`
              : 'Press "Run Options Auto-Pilot Cycle" or wait for NYSE 60s poll to populate live funnel'}
          </div>
        </div>

        {candidateFunnel.length > 0 ? (
          <div className="overflow-x-auto border border-zinc-800/80 rounded-lg bg-zinc-950/60">
            <table className="w-full text-left text-xs">
              <thead className="bg-zinc-950 border-b border-zinc-800 text-[10px] uppercase font-bold text-zinc-400">
                <tr>
                  <th className="py-2 px-3">Underlying</th>
                  <th className="py-2 px-3">TradingWarz Setup</th>
                  <th className="py-2 px-3">Grade</th>
                  <th className="py-2 px-3">VRP / Dyn DTE</th>
                  <th className="py-2 px-3">Strategy</th>
                  <th className="py-2 px-3">Risk % Eq</th>
                  <th className="py-2 px-3">Funnel Decision &amp; Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {candidateFunnel.map((item) => (
                  <tr key={item.symbol} className="hover:bg-zinc-900/50">
                    <td className="py-2 px-3 font-mono font-bold text-white">
                      {item.symbol}{' '}
                      <span className="text-zinc-500 font-normal">
                        {item.spotPrice !== null ? `$${item.spotPrice.toFixed(2)}` : 'N/A'}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-zinc-300">
                      {item.patternLabel}
                      {item.selectedContract && (
                        <span className="block text-[10px] font-mono text-emerald-300">
                          {item.selectedContract}
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-3 font-mono">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                          item.setupGrade === 'A+'
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                            : item.setupGrade === 'A'
                            ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/30'
                            : 'bg-zinc-800 text-zinc-400 border border-zinc-700'
                        }`}
                      >
                        {item.setupGrade}
                      </span>
                    </td>
                    <td className="py-2 px-3 font-mono text-[11px] text-zinc-300">
                      <div>{item.calibratedDteLabel}</div>
                      <div className="text-[10px] text-zinc-500">
                        {item.hv30Pct !== null ? `HV30 ${item.hv30Pct.toFixed(1)}%` : 'HV30 N/A'}
                        {item.vrpSpreadPct !== null
                          ? ` · VRP ${item.vrpSpreadPct >= 0 ? '+' : ''}${item.vrpSpreadPct.toFixed(1)}%`
                          : ''}
                      </div>
                    </td>
                    <td className="py-2 px-3 font-mono text-[11px] text-indigo-300">
                      {item.modeEvaluated}
                    </td>
                    <td className="py-2 px-3 font-mono text-[11px]">
                      {item.maxLossPctEquity !== undefined && item.maxLossPctEquity !== null ? (
                        <span className={item.maxLossPctEquity <= 1.0 ? 'text-emerald-400' : 'text-rose-400'}>
                          {item.maxLossPctEquity.toFixed(2)}%
                        </span>
                      ) : (
                        <span className="text-zinc-500">—</span>
                      )}
                    </td>
                    <td className="py-2 px-3 text-[11px]">
                      <span
                        className={`inline-block mr-2 px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                          item.outcome === 'SUBMITTED'
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                            : item.outcome === 'ERROR'
                            ? 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                            : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                        }`}
                      >
                        {item.outcome}
                      </span>
                      <span className="text-zinc-300">{item.reason}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-[11px] bg-zinc-950/60 border border-zinc-800/80 rounded-lg p-3 text-zinc-400">
            <div>
              <span className="font-semibold text-zinc-200 block">1. Market Scan Trigger</span>
              Auto-runs every 60s only when Auto-Pilot ACTIVE + NYSE Session OPEN ({marketSession}) + Alpaca Connected + Option Bot ARMED.
            </div>
            <div>
              <span className="font-semibold text-zinc-200 block">2. Setup &amp; Grade Qualification</span>
              Evaluates 6mo daily bars with TradingWarz OBIB/IBOB + 61.8% Fib Golden Zone. In CAUTIOUS markets, only Grade A+ clears.
            </div>
            <div>
              <span className="font-semibold text-zinc-200 block">3. Vertical Credit Spread Sizing</span>
              High-priced tickers route as 2-leg Bull Put / Bear Call Spreads (width − credit ≤ 1% equity) instead of failing the naked collateral cap.
            </div>
          </div>
        )}
      </div>

      {/* TAB NAVIGATION: Trade Journal, Open Positions, Brain */}
      <div className="flex items-center justify-between border-b border-zinc-800 pb-2">
        <div className="flex items-center space-x-2">
          <button
            onClick={() => setMainTab('journal')}
            className={`flex items-center space-x-2 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
              mainTab === 'journal'
                ? 'bg-zinc-800 text-white border border-zinc-700'
                : 'text-zinc-400 hover:text-white hover:bg-zinc-800/50'
            }`}
          >
            <Activity className="w-3.5 h-3.5 text-emerald-400" />
            <span>Options Trade Journal ({filteredHistory.length})</span>
          </button>

          <button
            onClick={() => setMainTab('open-positions')}
            className={`flex items-center space-x-2 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
              mainTab === 'open-positions'
                ? 'bg-zinc-800 text-white border border-zinc-700'
                : 'text-zinc-400 hover:text-white hover:bg-zinc-800/50'
            }`}
          >
            <Layers className="w-3.5 h-3.5 text-indigo-400" />
            <span>Active Open Positions ({liveOptionsAccount.positions.length})</span>
          </button>

          <button
            onClick={() => setMainTab('brain')}
            className={`flex items-center space-x-2 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
              mainTab === 'brain'
                ? 'bg-zinc-800 text-white border border-zinc-700'
                : 'text-zinc-400 hover:text-white hover:bg-zinc-800/50'
            }`}
          >
            <Brain className="w-3.5 h-3.5 text-purple-400" />
            <span>Options Active Memory Brain ({account.activeMemory.episodes.length} Episodes)</span>
          </button>
        </div>

        {/* Global Expand / Collapse All for Journal */}
        {mainTab === 'journal' && (
          <div className="flex items-center space-x-2">
            <button
              onClick={handleExpandAll}
              className="text-xs text-zinc-400 hover:text-zinc-200 px-2 py-1 rounded hover:bg-zinc-800 transition-colors"
            >
              Expand All
            </button>
            <span className="text-zinc-600">|</span>
            <button
              onClick={handleCollapseAll}
              className="text-xs text-zinc-400 hover:text-zinc-200 px-2 py-1 rounded hover:bg-zinc-800 transition-colors"
            >
              Collapse All
            </button>
          </div>
        )}
      </div>

      {/* TAB 1: OPTIONS TRADE JOURNAL (Concise Table Rows with Expandable Detailed Card) */}
      {mainTab === 'journal' && (
        <div className="space-y-4">
          {/* Filters Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 bg-zinc-900 p-3 rounded-lg border border-zinc-800">
            {/* Status Pills */}
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-zinc-500 mr-1 flex items-center">
                <Filter className="w-3 h-3 mr-1" /> Status:
              </span>
              {[
                { id: 'ALL', label: 'All Trades & Positions' },
                { id: 'OPEN', label: 'Active Open Positions' },
                { id: 'EXPIRED', label: '100% Expired Worthless' },
                { id: 'EARLY_TP', label: 'Early Take-Profit' },
                { id: 'BREAKEVEN', label: 'Break Even' },
              ].map((pill) => (
                <button
                  key={pill.id}
                  onClick={() => setStatusFilter(pill.id as any)}
                  className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                    statusFilter === pill.id
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                      : 'text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800'
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>

            {/* Year & Ticker Filter */}
            <div className="flex items-center space-x-3">
              <div className="flex items-center space-x-1 text-xs">
                <span className="text-zinc-500">Year:</span>
                {(['ALL', '2026', '2025'] as const).map((yr) => (
                  <button
                    key={yr}
                    onClick={() => setYearFilter(yr)}
                    className={`px-2 py-0.5 rounded text-xs ${
                      yearFilter === yr
                        ? 'bg-zinc-700 text-white font-bold'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {yr === 'ALL' ? 'All' : yr}
                  </button>
                ))}
              </div>

              <div className="flex items-center space-x-1 text-xs">
                <span className="text-zinc-500">Asset:</span>
                {(['ALL', 'SPY', 'QQQ', 'IWM', 'AAPL'] as const).map((tick) => (
                  <button
                    key={tick}
                    onClick={() => setTickerFilter(tick)}
                    className={`px-2 py-0.5 rounded text-xs ${
                      tickerFilter === tick
                        ? 'bg-zinc-700 text-white font-bold'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {tick}
                  </button>
                ))}
              </div>

              <div className="flex items-center space-x-1 text-xs">
                <span className="text-zinc-500">Session:</span>
                {(['ALL', 'REGULAR', 'PREMARKET', 'AFTERHOURS', '24/7'] as const).map((ses) => (
                  <button
                    key={ses}
                    onClick={() => setSessionFilter(ses)}
                    className={`px-2 py-0.5 rounded text-xs ${
                      sessionFilter === ses
                        ? 'bg-emerald-600 text-white font-bold'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    {ses}
                  </button>
                ))}
              </div>

              {/* Search input */}
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-2" />
                <input
                  type="text"
                  placeholder="Search contract, strike..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="bg-zinc-950 border border-zinc-800 rounded-lg pl-8 pr-3 py-1 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-emerald-500 w-44"
                />
              </div>
            </div>
          </div>

          {/* Table Container */}
          <div className="bg-zinc-900 border border-zinc-800 rounded-xl overflow-hidden shadow-lg">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-zinc-950/80 text-zinc-400 border-b border-zinc-800 uppercase tracking-wider font-semibold text-[11px]">
                  <tr>
                    <th className="py-3 px-4 w-8"></th>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Session</th>
                    <th className="py-3 px-4">Contract / Strike</th>
                    <th className="py-3 px-4">Type</th>
                    <th className="py-3 px-4">TradingWarz Confluence</th>
                    <th className="py-3 px-4">Expiration</th>
                    <th className="py-3 px-4 text-right">Profit ($)</th>
                    <th className="py-3 px-4 text-right">Return (%)</th>
                    <th className="py-3 px-4 text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {filteredHistory.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="py-10 px-4 text-center text-zinc-400">
                        <div className="max-w-md mx-auto space-y-1">
                          <p className="font-semibold text-zinc-300">
                            {isAlpacaConnected
                              ? 'No Alpaca Paper option positions or filled option orders yet.'
                              : 'Connect Alpaca Paper in server .env to view live option positions and execution history.'}
                          </p>
                          <p className="text-[11px] text-zinc-500">
                            Every Alpaca Paper OCC option fill is mirrored automatically into your Local Trade Journal.
                          </p>
                        </div>
                      </td>
                    </tr>
                  ) : (
                    filteredHistory.map((trade) => {
                    const isExpanded = expandedRowIds.has(trade.id);
                    const isWin = trade.profitDollars > 0;
                    const isBreakEven = trade.outcomeReason === 'Break Even';

                    return (
                      <React.Fragment key={trade.id}>
                        {/* Concise Default Row */}
                        <tr
                          onClick={() => toggleRowExpand(trade.id)}
                          className={`cursor-pointer transition-colors hover:bg-zinc-800/40 ${
                            isExpanded ? 'bg-zinc-800/30' : ''
                          }`}
                        >
                          <td className="py-3 px-4 text-zinc-500">
                            {isExpanded ? (
                              <ChevronDown className="w-4 h-4 text-emerald-400" />
                            ) : (
                              <ChevronRight className="w-4 h-4 text-zinc-400" />
                            )}
                          </td>
                          <td className="py-3 px-4 font-mono text-zinc-300 whitespace-nowrap">
                            {trade.date}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                              (trade.session || 'REGULAR') === '24/7'
                                ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40'
                                : (trade.session || 'REGULAR') === 'PREMARKET'
                                ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                                : (trade.session || 'REGULAR') === 'AFTERHOURS'
                                ? 'bg-purple-500/20 text-purple-300 border-purple-500/40'
                                : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                            }`}>
                              {trade.session || 'REGULAR'}
                            </span>
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            <div className="flex items-center space-x-2">
                              <span className="font-bold text-white font-mono">{trade.contract}</span>
                              <span className="text-[10px] px-1.5 py-0.2 rounded bg-zinc-800 text-zinc-400 border border-zinc-700 font-mono">
                                {trade.ticker}
                              </span>
                            </div>
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                                trade.boughtSold === 'Bought'
                                  ? 'bg-sky-500/20 text-sky-300 border-sky-500/30'
                                  : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                              }`}
                            >
                              {trade.boughtSold === 'Bought' ? 'BOUGHT' : 'SOLD'} {trade.optionType || 'PUT'}
                            </span>
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap text-zinc-300">
                            <span className="inline-flex items-center space-x-1 text-xs">
                              <Sparkles className="w-3 h-3 text-indigo-400" />
                              <span>{trade.tradingWarzPattern?.replace(/_/g, ' ') || 'Golden Zone 61.8%'}</span>
                            </span>
                          </td>
                          <td className="py-3 px-4 text-zinc-400 whitespace-nowrap">
                            {trade.expiration}
                          </td>
                          <td className="py-3 px-4 text-right font-mono font-bold whitespace-nowrap">
                            <span className={isWin ? 'text-emerald-400' : isBreakEven ? 'text-amber-400' : 'text-rose-400'}>
                              {trade.profitDollars >= 0 ? '+' : ''}${trade.profitDollars.toLocaleString('en-US', { minimumFractionDigits: 2 })}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-right font-mono font-semibold whitespace-nowrap">
                            <span className={isWin ? 'text-emerald-400' : isBreakEven ? 'text-amber-400' : 'text-rose-400'}>
                              {trade.profitPercent}%
                            </span>
                          </td>
                          <td className="py-3 px-4 text-center whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                trade.status === 'Open'
                                  ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 font-mono'
                                  : trade.outcomeReason === 'Expired Worthless'
                                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                                  : trade.outcomeReason === 'Early Take-Profit'
                                  ? 'bg-blue-500/20 text-blue-300 border border-blue-500/30'
                                  : 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                              }`}
                            >
                              {trade.status === 'Open' ? 'OPEN' : trade.outcomeReason}
                            </span>
                          </td>
                        </tr>

                        {/* Expandable Deep Analytics Card */}
                        {isExpanded && (
                          <tr className="bg-zinc-950/90 border-t border-b border-zinc-800">
                            <td colSpan={10} className="p-5">
                              <div className="bg-zinc-900/90 border border-zinc-800 rounded-xl p-5 space-y-4 shadow-xl">
                                {/* Card Header with Contract Info */}
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-3 border-b border-zinc-800 gap-2">
                                  <div className="flex items-center space-x-3">
                                    <div className="w-9 h-9 rounded-lg bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400 font-bold text-sm">
                                      {trade.ticker}
                                    </div>
                                    <div>
                                      <div className="flex items-center space-x-2">
                                        <span className="font-bold text-white text-base font-mono">
                                          {trade.contract}
                                        </span>
                                        <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold border border-emerald-500/30">
                                          {trade.outcomeReason}
                                        </span>
                                      </div>
                                      <div className="text-xs text-zinc-400 mt-0.5">
                                        Expiration: {trade.expiration} • Strike: ${trade.strike.toLocaleString()} ({trade.underlyingReferenceAvailable === false ? 'Underlying reference unavailable' : `${trade.strikeDistancePercent}% OTM Safety Margin`})
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex items-center space-x-2">
                                    <button
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onSelectSymbolForChart(trade.ticker);
                                      }}
                                      className="flex items-center space-x-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700 transition-colors"
                                    >
                                      <LineChart className="w-3.5 h-3.5 text-indigo-400" />
                                      <span>Technical Chart</span>
                                    </button>
                                  </div>
                                </div>

                                {/* Greeks & Mathematical Telemetry Grid */}
                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                  <div className="bg-zinc-950/70 p-3 rounded-lg border border-zinc-800/80">
                                    <div className="text-[10px] text-zinc-500 uppercase font-semibold">Delta Sensitivity (Δ)</div>
                                    <div className="text-base font-mono font-bold text-white mt-1">
                                      {trade.greeksAvailable === false ? 'N/A' : `-${trade.delta.toFixed(3)}`}
                                    </div>
                                    <div className="text-[10px] text-emerald-400 mt-0.5">
                                      {trade.greeksAvailable === false ? 'OPRA Greeks unavailable' : `~${((1 - trade.delta) * 100).toFixed(0)}% Probability of Profit`}
                                    </div>
                                  </div>

                                  <div className="bg-zinc-950/70 p-3 rounded-lg border border-zinc-800/80">
                                    <div className="text-[10px] text-zinc-500 uppercase font-semibold">Theta Decay Rate (Θ)</div>
                                    <div className="text-base font-mono font-bold text-purple-400 mt-1">
                                      {trade.greeksAvailable === false ? 'N/A' : `+${trade.thetaPerDay.toFixed(2)}/day`}
                                    </div>
                                    <div className="text-[10px] text-zinc-400 mt-0.5">Calendar Time Harvest</div>
                                  </div>

                                  <div className="bg-zinc-950/70 p-3 rounded-lg border border-zinc-800/80">
                                    <div className="text-[10px] text-zinc-500 uppercase font-semibold">Golden Zone 61.8% Floor</div>
                                    <div className="text-base font-mono font-bold text-indigo-400 mt-1">
                                      ${trade.goldenZoneSupportLevel.toLocaleString()}
                                    </div>
                                    <div className="text-[10px] text-emerald-400 mt-0.5">
                                      Strike is +${(trade.goldenZoneSupportLevel - trade.strike).toFixed(0)} below floor
                                    </div>
                                  </div>

                                  <div className="bg-zinc-950/70 p-3 rounded-lg border border-zinc-800/80">
                                    <div className="text-[10px] text-zinc-500 uppercase font-semibold">Realized Net Gain</div>
                                    <div className="text-base font-mono font-bold text-emerald-400 mt-1">
                                      +${trade.profitDollars.toLocaleString('en-US', { minimumFractionDigits: 2 })}
                                    </div>
                                    <div className="text-[10px] text-zinc-400 mt-0.5">
                                      {trade.profitPercent}% of Max Premium
                                    </div>
                                  </div>
                                </div>

                                {/* TradingWarz Confluence Details */}
                                <div className="bg-indigo-950/20 border border-indigo-500/20 rounded-lg p-3 text-xs">
                                  <div className="flex items-center space-x-1.5 font-semibold text-indigo-300">
                                    <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
                                    <span>TradingWarz Pattern Confluence:</span>
                                    <span className="text-white font-bold ml-1">
                                      {trade.tradingWarzPattern?.replace(/_/g, ' ') || 'Golden Zone Reversal'}
                                    </span>
                                  </div>
                                  <p className="text-zinc-400 mt-1 leading-relaxed">
                                    Compression pattern occurred on the daily timeframe as the index consolidated near support. Volatility was crushed within the mother bar range, establishing a tight invalidation barrier above our put strike.
                                  </p>
                                </div>

                                {/* Why the Bot Opened This Option Position Thesis */}
                                <div className="bg-zinc-950/60 border border-zinc-800 rounded-lg p-3 text-xs">
                                  <div className="flex items-center space-x-1.5 font-semibold text-emerald-400">
                                    <Bot className="w-3.5 h-3.5 text-emerald-400" />
                                    <span>Why the Bot Opened This Option Position:</span>
                                  </div>
                                  <p className="text-zinc-300 mt-1.5 leading-relaxed font-sans">
                                    {trade.whyOpenedThesis}
                                  </p>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: ACTIVE OPEN POSITIONS (Live Alpaca Paper Positions) */}
      {mainTab === 'open-positions' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white flex items-center space-x-2">
              <Layers className="w-4 h-4 text-emerald-400" />
              <span>Active Open Options Positions ({liveOptionsAccount.positions.length})</span>
            </h3>
            <span className="text-xs text-zinc-400">
              Total Accruing Theta: <strong className="text-purple-400">{stats.dailyThetaAvailable ? `+${stats.dailyThetaIncome.toFixed(2)}/day` : "N/A — fresh OPRA Greeks required"}</strong>
            </span>
          </div>

          {liveOptionsAccount.positions.length === 0 ? (
            <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-8 text-center text-zinc-400">
              <Bot className="w-8 h-8 text-zinc-600 mx-auto mb-2" />
              <p>No active option contracts open in your Alpaca Paper account.</p>
              <p className="text-xs text-zinc-500 mt-1">
                Click "Run Options Auto-Pilot Cycle" to scan OCC option chains for TradingWarz Golden Zone setups on SPY, QQQ, IWM, AAPL, NVDA &amp; MSFT.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {liveOptionsAccount.positions.map((pos) => {
                const profitPct = pos.unrealizedPnLPercent;
                return (
                  <div
                    key={pos.id}
                    className="bg-zinc-900 border border-zinc-800 rounded-xl p-5 shadow-lg space-y-4"
                  >
                    {/* Position Header */}
                    <div className="flex items-start justify-between">
                      <div className="flex items-center space-x-3">
                        <div className="w-10 h-10 rounded-lg bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center font-bold text-emerald-400">
                          {pos.ticker}
                        </div>
                        <div>
                          <div className="flex items-center space-x-2">
                            <span className="font-bold text-white font-mono text-sm">{pos.contract}</span>
                            <span className="text-[10px] px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 font-bold">
                              {pos.setupGrade} Setup
                            </span>
                          </div>
                          <div className="text-xs text-zinc-400 mt-0.5">
                            {pos.contractsCount} Contract(s) • DTE: {pos.dteDaysRemaining} Days • Strike: ${pos.strike.toLocaleString()}
                            <span className="block text-[11px] text-emerald-400/80 font-mono mt-0.5">
                              Opened: {pos.entryDate} (Bucharest Time)
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="text-right">
                        <div className="text-xs text-zinc-400">Unrealized P&L</div>
                        <div className="text-base font-bold font-mono text-emerald-400">
                          +${pos.unrealizedPnL.toFixed(2)} (+{pos.unrealizedPnLPercent}%)
                        </div>
                      </div>
                    </div>

                    {/* Progress Bar towards 75% Profit Target */}
                    <div>
                      <div className="flex items-center justify-between text-[11px] mb-1">
                        <span className="text-zinc-400">Theta Harvest Progress:</span>
                        <span className="font-semibold text-emerald-400">
                          {pos.unrealizedPnLPercent}% / {pos.profitTargetPercent}% Target
                        </span>
                      </div>
                      <div className="w-full h-2 rounded-full bg-zinc-800 overflow-hidden">
                        <div
                          className="h-full bg-gradient-to-r from-emerald-500 to-indigo-500 transition-all duration-500"
                          style={{
                            width: `${Math.min(100, Math.max(0, (pos.unrealizedPnLPercent / pos.profitTargetPercent) * 100))}%`,
                          }}
                        />
                      </div>
                    </div>

                    {/* Greeks & Context Stats */}
                    <div className="grid grid-cols-3 gap-2 text-center text-xs bg-zinc-950/60 p-2.5 rounded-lg border border-zinc-800">
                      <div>
                        <div className="text-[10px] text-zinc-500 uppercase font-semibold">Delta</div>
                        <div className="font-mono font-bold text-white">{pos.greeksAvailable === false ? 'N/A' : pos.delta.toFixed(3)}</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-zinc-500 uppercase font-semibold">Daily Theta</div>
                        <div className="font-mono font-bold text-purple-400">{pos.greeksAvailable === false ? 'N/A' : `+${pos.dailyTheta.toFixed(2)}/day`}</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-zinc-500 uppercase font-semibold">Strike Distance</div>
                        <div className="font-mono font-bold text-emerald-400">{pos.underlyingReferenceAvailable === false ? 'N/A' : `${pos.strikeDistancePercent}% OTM`}</div>
                      </div>
                    </div>

                    {/* Thesis */}
                    <p className="text-xs text-zinc-400 leading-relaxed bg-zinc-950/30 p-2.5 rounded border border-zinc-800/60">
                      {pos.whyOpenedThesis}
                    </p>

                    {/* Position Action Buttons */}
                    <div className="flex items-center justify-between pt-2 border-t border-zinc-800">
                      <button
                        onClick={() => onSelectSymbolForChart(pos.ticker)}
                        className="text-xs text-zinc-400 hover:text-zinc-200 flex items-center space-x-1"
                      >
                        <LineChart className="w-3.5 h-3.5 text-indigo-400" />
                        <span>Chart View</span>
                      </button>

                      <div className="flex items-center space-x-2">
                        <button
                          onClick={() => setPositionToClose(pos)}
                          className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white transition-colors"
                        >
                          Close on Alpaca ({pos.unrealizedPnL >= 0 ? '+' : ''}${pos.unrealizedPnL.toFixed(2)})
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: OPTIONS ACTIVE LEARNING BRAIN */}
      {mainTab === 'brain' && (
        <div className="space-y-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-5 shadow-lg">
            {/* Header with Title and Relearn/Export Actions */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-2">
              <div className="flex items-center space-x-2 text-sm font-bold text-white">
                <Brain className="w-4 h-4 text-purple-400" />
                <span>Options Active Memory & Continual Learning Architecture (FinRL & TradeMemory)</span>
              </div>
              <div className="flex items-center space-x-2">
                <button
                  onClick={handleRelearnFromHistory}
                  disabled={isRelearningMemory}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white flex items-center space-x-1.5 transition-colors shadow"
                  title="Re-run synthesis and reflection across recorded trade history"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRelearningMemory ? 'animate-spin' : ''}`} />
                  <span>{isRelearningMemory ? 'Synthesizing...' : 'Relearn from Trade History'}</span>
                </button>
                <button
                  onClick={handleExportMemoryJSON}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700 flex items-center space-x-1.5 transition-colors"
                  title="Export Memory Bank as JSON"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export JSON</span>
                </button>
              </div>
            </div>

            <p className="text-xs text-zinc-400 max-w-3xl leading-relaxed">
              The Options Engine utilizes continual reinforcement learning from real Alpaca Paper trade episodes. It analyzes win velocity, IV crush kinetics, and TradingWarz Golden Zone reliability to autonomously calibrate Delta distance and profit take targets.
            </p>

            {/* Top Metric Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 mt-4">
              <div className="bg-zinc-950 p-3 rounded-lg border border-zinc-800">
                <div className="text-[10px] text-zinc-500 uppercase font-semibold">Learned Episodes</div>
                <div className="text-xl font-bold text-white mt-1">
                  {account.activeMemory.episodes?.length || account.activeMemory.learningIterations}
                </div>
                <div className="text-[10px] text-purple-400">
                  {liveOptionsAccount.tradeHistory.length} Live Closed Trade(s) Loaded
                </div>
              </div>
              <div className="bg-zinc-950 p-3 rounded-lg border border-zinc-800">
                <div className="text-[10px] text-zinc-500 uppercase font-semibold">Calibrated Delta Cap</div>
                <div className="text-xl font-bold text-emerald-400 mt-1">≤ {account.activeMemory.calibratedMaxDelta} Δ</div>
                <div className="text-[10px] text-zinc-400">Target OTM Put Delta</div>
              </div>
              <div className="bg-zinc-950 p-3 rounded-lg border border-zinc-800">
                <div className="text-[10px] text-zinc-500 uppercase font-semibold">Optimal TP Target</div>
                <div className="text-xl font-bold text-indigo-400 mt-1">{account.activeMemory.calibratedProfitTakePct}%</div>
                <div className="text-[10px] text-zinc-400">Early Profit Lock Target</div>
              </div>
              <div className="bg-zinc-950 p-3 rounded-lg border border-zinc-800">
                <div className="text-[10px] text-zinc-500 uppercase font-semibold">Total Theta Harvested</div>
                <div className="text-xl font-bold text-emerald-400 mt-1">
                  ${account.activeMemory.totalThetaHarvested.toLocaleString('en-US', { minimumFractionDigits: 2 })}
                </div>
                <div className="text-[10px] text-emerald-400">Realized Premium Record</div>
              </div>
            </div>

            {/* Options Market Regime Attribution Matrix (Separate from Equities) */}
            <div className="mt-5" data-testid="options-regime-matrix">
              <h4 className="text-xs font-bold text-zinc-300 uppercase tracking-wider mb-2 flex items-center space-x-1.5">
                <Activity className="w-3.5 h-3.5 text-cyan-400" />
                <span>Options Theta Edge by Entry Market Regime (Bayesian K=8):</span>
              </h4>
              {(() => {
                const optRegimeRows: RegimePerformanceStat[] = Object.values(
                  account.activeMemory.regimeStats || {}
                )
                  .filter((r) => r.assetMode === 'OPTIONS' && r.axis !== 'SENTIMENT_X_SETUP')
                  .sort((a, b) => b.tradesCount - a.tradesCount || b.shrunkMultiplier - a.shrunkMultiplier);

                if (optRegimeRows.length === 0) {
                  return (
                    <div className="p-3 rounded-lg bg-zinc-950/70 border border-zinc-800/80 text-xs text-zinc-400">
                      Click <strong className="text-zinc-200">Relearn from Trade History</strong> or close Alpaca options trades to attribute short put performance by Sentiment, VIX level &amp; Structural Zone separately from Equities.
                    </div>
                  );
                }

                return (
                  <div className="overflow-x-auto border border-zinc-800/80 rounded-lg bg-zinc-950/60">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-zinc-800 text-[10px] uppercase tracking-wider text-zinc-400">
                        <tr>
                          <th className="py-2 px-3">Axis</th>
                          <th className="py-2 px-3">Entry Market Regime</th>
                          <th className="py-2 px-3 text-right">Contracts (n)</th>
                          <th className="py-2 px-3 text-right">Win Rate</th>
                          <th className="py-2 px-3 text-right">Net Theta P&amp;L</th>
                          <th className="py-2 px-3 text-right">Bayesian Scale</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-800/60 font-mono tabular-nums">
                        {optRegimeRows.slice(0, 8).map((row) => (
                          <tr key={row.regimeKey}>
                            <td className="py-1.5 px-3 text-[10px] text-zinc-500">{row.axis}</td>
                            <td className="py-1.5 px-3 text-zinc-200 font-semibold">{row.label}</td>
                            <td className="py-1.5 px-3 text-right text-zinc-300">
                              {row.tradesCount}
                              {!row.sampleSufficient && (
                                <span className="text-[10px] text-zinc-500 ml-1">(n&lt;10)</span>
                              )}
                            </td>
                            <td className="py-1.5 px-3 text-right text-zinc-200">{row.winRate.toFixed(1)}%</td>
                            <td
                              className={`py-1.5 px-3 text-right font-bold ${
                                row.totalPnL >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {row.totalPnL >= 0 ? '+' : '-'}${Math.abs(row.totalPnL).toFixed(2)}
                            </td>
                            <td className="py-1.5 px-3 text-right text-cyan-300 font-bold">
                              {row.shrunkMultiplier.toFixed(2)}x
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
              })()}
            </div>

            {/* 20-Year CBOE PUT vs SPX & VIX Velocity Regime Benchmark */}
            <div className="mt-5" data-testid="putwrite-20y-benchmark">
              {(() => {
                const livePutAssessment = evaluatePutWriteVixVelocityRegime(
                  marketHealth?.current.vix ?? null,
                  marketHealth?.current.vix5dChangePct ?? null,
                );
                const summary = PUT_WRITE_20Y_BENCHMARK_SUMMARY;
                return (
                  <div className="rounded-lg bg-zinc-950/75 border border-zinc-800/90 p-3.5 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                      <div className="flex items-center space-x-2">
                        <Scale className="w-3.5 h-3.5 text-emerald-400" />
                        <h4 className="text-xs font-bold text-zinc-200 uppercase tracking-wider">
                          20Y Empirical PutWrite Benchmark (CBOE PUT vs SPX · 2007–2026)
                        </h4>
                      </div>
                      <span
                        className={`text-[11px] font-mono px-2 py-0.5 rounded border ${
                          livePutAssessment.avoidShortPut
                            ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                            : livePutAssessment.action === 'SWEET_SPOT_RECOVERY'
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                            : 'bg-zinc-900 text-zinc-300 border-zinc-700'
                        }`}
                      >
                        Live: {livePutAssessment.note}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                      <div className="bg-zinc-900/70 border border-zinc-800 rounded p-2">
                        <div className="text-[10px] text-zinc-500 uppercase">Sharpe (2007–2026)</div>
                        <div className="font-mono font-bold text-emerald-400 mt-0.5">
                          {summary.putIndex.sharpeRatio.toFixed(3)} <span className="text-zinc-500 font-normal text-[11px]">vs {summary.spxIndex.sharpeRatio.toFixed(3)} SPX</span>
                        </div>
                      </div>
                      <div className="bg-zinc-900/70 border border-zinc-800 rounded p-2">
                        <div className="text-[10px] text-zinc-500 uppercase">Annualized Vol</div>
                        <div className="font-mono font-bold text-cyan-300 mt-0.5">
                          {summary.putIndex.annualizedVolPct}% <span className="text-zinc-500 font-normal text-[11px]">vs {summary.spxIndex.annualizedVolPct}% SPX</span>
                        </div>
                      </div>
                      <div className="bg-zinc-900/70 border border-zinc-800 rounded p-2">
                        <div className="text-[10px] text-zinc-500 uppercase">Max Drawdown</div>
                        <div className="font-mono font-bold text-emerald-400 mt-0.5">
                          {summary.putIndex.maxDrawdownPct}% <span className="text-zinc-500 font-normal text-[11px]">vs {summary.spxIndex.maxDrawdownPct}% SPX</span>
                        </div>
                      </div>
                      <div className="bg-zinc-900/70 border border-zinc-800 rounded p-2">
                        <div className="text-[10px] text-zinc-500 uppercase">2008 / 2022 DD</div>
                        <div className="font-mono font-bold text-zinc-200 mt-0.5">
                          {summary.putIndex.gfc2008DrawdownPct}% / {summary.putIndex.bear2022DrawdownPct}%
                        </div>
                      </div>
                    </div>

                    <div className="overflow-x-auto border border-zinc-800/80 rounded-lg">
                      <table className="w-full text-left text-[11px]">
                        <thead className="border-b border-zinc-800 text-[10px] uppercase tracking-wider text-zinc-400 bg-zinc-900/60">
                          <tr>
                            <th className="py-1.5 px-2.5">VIX Regime (2007–2026)</th>
                            <th className="py-1.5 px-2.5 text-right">Days</th>
                            <th className="py-1.5 px-2.5 text-right">21D Win</th>
                            <th className="py-1.5 px-2.5 text-right">21D Mean PUT</th>
                            <th className="py-1.5 px-2.5 text-right">P5 Tail (21D)</th>
                            <th className="py-1.5 px-2.5 text-right">Bot Policy</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-800/60 font-mono tabular-nums">
                          {PUT_WRITE_VIX_REGIME_STATS.map((row) => {
                            const isActive = livePutAssessment.regimeKey === row.key;
                            return (
                              <tr key={row.key} className={isActive ? 'bg-cyan-500/10' : undefined}>
                                <td className="py-1.5 px-2.5 font-sans text-zinc-200 font-medium">
                                  {row.vixCondition}
                                  {isActive && <span className="ml-1.5 text-[10px] text-cyan-300 font-mono">[ACTIVE]</span>}
                                </td>
                                <td className="py-1.5 px-2.5 text-right text-zinc-400">{row.sampleDays}</td>
                                <td className="py-1.5 px-2.5 text-right text-emerald-400 font-semibold">{row.forward21dWinRatePct}%</td>
                                <td className="py-1.5 px-2.5 text-right text-zinc-200">+{row.forward21dMeanPutPct.toFixed(2)}%</td>
                                <td className={`py-1.5 px-2.5 text-right ${row.forward21dP5PutPct <= -12 ? 'text-rose-400 font-bold' : 'text-zinc-400'}`}>
                                  {row.forward21dP5PutPct.toFixed(1)}%
                                </td>
                                <td className="py-1.5 px-2.5 text-right">
                                  {row.action === 'TAIL_EXPANSION_AVOID' ? (
                                    <span className="text-rose-400 font-bold">Avoid Short Put</span>
                                  ) : row.action === 'SWEET_SPOT_RECOVERY' ? (
                                    <span className="text-emerald-400 font-bold">Sweet Spot (+8)</span>
                                  ) : row.action === 'CAUTIOUS_LOW_VRP' ? (
                                    <span className="text-amber-300">Selective VRP</span>
                                  ) : (
                                    <span className="text-zinc-300">Standard Carry</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* Autonomous Policy Rules Formulated by Memory Brain */}
            <div className="mt-5">
              <h4 className="text-xs font-bold text-zinc-300 uppercase tracking-wider mb-2 flex items-center space-x-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>Autonomous Policy Rules Formulated by Memory Brain:</span>
              </h4>
              <div className="space-y-1.5">
                {account.activeMemory.learnedRules.map((rule, idx) => (
                  <div
                    key={idx}
                    className="p-2.5 rounded-lg bg-zinc-950/70 border border-zinc-800/80 text-xs text-zinc-300 flex items-start space-x-2"
                  >
                    <span className="text-emerald-400 font-bold font-mono">[{idx + 1}]</span>
                    <span>{rule}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* Episodic Memory Journal with Filters & Pagination */}
            <div className="mt-6 border-t border-zinc-800 pt-5">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-3">
                <div className="flex items-center space-x-2">
                  <Activity className="w-3.5 h-3.5 text-purple-400" />
                  <h4 className="text-xs font-bold text-zinc-200 uppercase tracking-wider">
                    Epistemic Memory Trade Episodes ({filteredEpisodes.length} Loaded):
                  </h4>
                </div>

                {/* Outcome Filter Buttons */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {(['ALL', 'WIN', 'BREAKEVEN', 'LOSS'] as const).map((outcome) => {
                    const count = outcome === 'ALL'
                      ? (account.activeMemory.episodes?.length || 0)
                      : (account.activeMemory.episodes?.filter((e) => e.outcome === outcome).length || 0);

                    const label = outcome === 'ALL' ? 'All' : outcome === 'WIN' ? 'Wins' : outcome === 'BREAKEVEN' ? 'Break-Even' : 'Loss/Order Error';

                    return (
                      <button
                        key={outcome}
                        onClick={() => setMemoryOutcomeFilter(outcome)}
                        className={`px-2.5 py-1 rounded text-[11px] font-semibold transition-colors ${
                          memoryOutcomeFilter === outcome
                            ? 'bg-purple-600 text-white'
                            : 'bg-zinc-950 text-zinc-400 hover:text-white border border-zinc-800'
                        }`}
                      >
                        {label} ({count})
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Sub-bar: Search input & Display count toggle */}
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-3 bg-zinc-950/60 p-2 rounded-lg border border-zinc-800/80">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-2" />
                  <input
                    type="text"
                    placeholder="Search episode by contract, pattern (e.g. Holy Grail), or learned rule..."
                    value={memorySearchQuery}
                    onChange={(e) => setMemorySearchQuery(e.target.value)}
                    className="w-full bg-zinc-900 border border-zinc-800 rounded pl-8 pr-3 py-1 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-purple-500"
                  />
                </div>

                <div className="flex items-center space-x-1.5 text-xs text-zinc-400">
                  <span className="text-[11px]">Show:</span>
                  {[20, 50, 0].map((limit) => (
                    <button
                      key={limit}
                      onClick={() => setEpisodesDisplayLimit(limit)}
                      className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                        episodesDisplayLimit === limit
                          ? 'bg-zinc-800 text-purple-400 font-bold border border-purple-500/40'
                          : 'bg-zinc-900 text-zinc-400 hover:text-white'
                      }`}
                    >
                      {limit === 0 ? `All (${filteredEpisodes.length})` : limit}
                    </button>
                  ))}
                </div>
              </div>

              {/* Episodes List */}
              <div className="space-y-2 max-h-[600px] overflow-y-auto pr-1">
                {displayedEpisodes.map((ep) => {
                  const isWin = ep.outcome === 'WIN';
                  const isBreakEven = ep.outcome === 'BREAKEVEN';

                  return (
                    <div
                      key={ep.id}
                      className="p-3 rounded-lg bg-zinc-950/90 border border-zinc-800 text-xs space-y-1.5 hover:border-zinc-700 transition-colors"
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-bold text-white font-mono">{ep.contract}</span>
                          <span className="text-[10px] px-1.5 py-0.2 rounded bg-indigo-500/20 text-indigo-300 font-medium">
                            {ep.tradingWarzPattern}
                          </span>
                          <span
                            className={`text-[9px] px-1.5 py-0.2 rounded font-bold uppercase ${
                              isWin
                                ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                                : isBreakEven
                                ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                                : 'bg-rose-500/20 text-rose-400 border border-rose-500/30'
                            }`}
                          >
                            {ep.outcome}
                          </span>
                          {ep.entryMarketContext && (
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-cyan-500/10 text-cyan-300 border border-cyan-500/25">
                              {formatEntryMarketContextBadge(ep.entryMarketContext)}
                            </span>
                          )}
                        </div>
                        <span
                          className={`font-bold font-mono ${
                            isWin ? 'text-emerald-400' : isBreakEven ? 'text-amber-400' : 'text-rose-400'
                          }`}
                        >
                          {ep.pnl >= 0 ? '+' : ''}${ep.pnl.toLocaleString('en-US', { minimumFractionDigits: 2 })} ({ep.pnlPercent >= 0 ? '+' : ''}{ep.pnlPercent}%)
                        </span>
                      </div>

                      <p className="text-zinc-400 italic text-[11px] leading-relaxed">
                        "{ep.reflectionCritique}"
                      </p>

                      <div className="text-[11px] text-zinc-300 font-medium flex items-start space-x-1">
                        <span className="text-purple-400">💡</span>
                        <span>
                          <strong className="text-purple-300">Rule Synthesized:</strong> {ep.learnedRule}
                        </span>
                      </div>
                    </div>
                  );
                })}

                {displayedEpisodes.length === 0 && (
                  <div className="p-8 text-center text-zinc-500 text-xs bg-zinc-950/50 rounded-lg border border-zinc-800">
                    No memory episodes found matching filter "{memorySearchQuery}".
                  </div>
                )}
              </div>

              {/* Footer status counter */}
              <div className="flex items-center justify-between text-[11px] text-zinc-500 mt-2 px-1">
                <span>
                  Showing {displayedEpisodes.length} of {filteredEpisodes.length} filtered episodes ({account.activeMemory.episodes?.length || 0} total)
                </span>
                {episodesDisplayLimit > 0 && filteredEpisodes.length > episodesDisplayLimit && (
                  <button
                    onClick={() => setEpisodesDisplayLimit(0)}
                    className="text-purple-400 hover:text-purple-300 underline"
                  >
                    Load all {filteredEpisodes.length} episodes
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* RISK CONTROLS MODAL */}
      {showSettingsModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
              <h3 className="text-sm font-bold text-white flex items-center space-x-2">
                <Sliders className="w-4 h-4 text-purple-400" />
                <span>Options Harvesting & Risk Parameters</span>
              </h3>
              <button
                onClick={() => setShowSettingsModal(false)}
                className="text-zinc-400 hover:text-white"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveSettings} noValidate className="space-y-4 text-xs">
              <div>
                <label className="block text-zinc-300 font-medium mb-1">
                  Target Put Delta (Default 0.12 = 88% POP):
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0.05"
                  max="0.25"
                  value={tempDelta}
                  onChange={(e) => setTempDelta(parseFloat(e.target.value))}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg p-2 text-white font-mono"
                />
                <span className="text-[11px] text-zinc-500 mt-1 block">
                  Lower delta (e.g. 0.08) offers deeper OTM safety margin (92% win rate).
                </span>
              </div>

              <div>
                <label className="block text-zinc-300 font-medium mb-1">
                  Early Profit-Taking Threshold (% of Max Premium):
                </label>
                <input
                  type="number"
                  step="5"
                  min="50"
                  max="95"
                  value={tempProfitTake}
                  onChange={(e) => setTempProfitTake(parseInt(e.target.value, 10))}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg p-2 text-white font-mono"
                />
                <span className="text-[11px] text-zinc-500 mt-1 block">
                  Capturing 70-85% early eliminates tail gamma risk into Thursday/Friday expiration.
                </span>
              </div>

              <div>
                <label className="block text-zinc-300 font-medium mb-1">
                  Minimum Days to Expiration (DTE):
                </label>
                <input
                  type="number"
                  min="3"
                  max="21"
                  value={tempMinDte}
                  onChange={(e) => setTempMinDte(parseInt(e.target.value, 10))}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg p-2 text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-zinc-300 font-medium mb-1">
                  Max Simultaneous Open Option Contracts:
                </label>
                <input
                  type="number"
                  min="1"
                  max="10"
                  value={tempMaxPositions}
                  onChange={(e) => setTempMaxPositions(parseInt(e.target.value, 10))}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg p-2 text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-zinc-300 font-medium mb-1">
                  Commission per Contract per Leg ($):
                </label>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  max={OPTIONS_COMMISSION_PER_CONTRACT_MAX}
                  value={Number.isFinite(tempCommission) ? tempCommission : ''}
                  onChange={(e) => setTempCommission(parseFloat(e.target.value))}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg p-2 text-white font-mono"
                />
                <span className="text-[11px] text-zinc-500 mt-1 block">
                  Charged on every execution leg: once at expiry, twice on an early or manual close.
                </span>
              </div>

              <div>
                <label className="block text-zinc-300 font-medium mb-1">
                  Automated Options Strategy Mode:
                </label>
                <select
                  data-testid="options-strategy-mode-select"
                  value={tempStrategyMode}
                  onChange={(e) => setTempStrategyMode(e.target.value as OptionsBotStrategyMode)}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg p-2 text-white font-mono"
                >
                  <option value="BOTH">BOTH / ADAPTIVE (Vertical Credit Spreads + Short Puts + Longs)</option>
                  <option value="CREDIT_SPREAD">CREDIT SPREAD ONLY (Bull Put / Bear Call Spread ≤ 1% Risk)</option>
                  <option value="BUY_LONG">BUY LONG ONLY (Long Calls / Long Puts)</option>
                  <option value="SELL_PUT">SELL PUT ONLY (Cash-Secured Short Puts)</option>
                </select>
                <span className="text-[11px] text-zinc-500 mt-1 block">
                  Vertical Credit Spreads cap max loss at (width − credit) × $100 ≤ 1% equity so SPY/QQQ/NVDA can execute safely.
                </span>
              </div>

              <div className="flex items-center space-x-2 pt-2">
                <input
                  type="checkbox"
                  id="dynamicDteCalibration"
                  data-testid="options-dynamic-dte-checkbox"
                  checked={tempUseDynamicDte}
                  onChange={(e) => setTempUseDynamicDte(e.target.checked)}
                  className="rounded bg-zinc-950 border-zinc-800 text-cyan-500 focus:ring-0"
                />
                <label htmlFor="dynamicDteCalibration" className="text-zinc-300 font-medium cursor-pointer">
                  Calibrate Target DTE dynamically from Live IV Rank &amp; VRP
                </label>
              </div>

              <div className="flex items-center space-x-2 pt-1">
                <input
                  type="checkbox"
                  id="strictFilter"
                  checked={tempStrictFilter}
                  onChange={(e) => setTempStrictFilter(e.target.checked)}
                  className="rounded bg-zinc-950 border-zinc-800 text-emerald-500 focus:ring-0"
                />
                <label htmlFor="strictFilter" className="text-zinc-300 font-medium cursor-pointer">
                  Require strict TradingWarz A+ / A setup confluence
                </label>
              </div>

              <div className="flex justify-end space-x-2 pt-4 border-t border-zinc-800">
                <button
                  type="button"
                  onClick={() => setShowSettingsModal(false)}
                  className="px-4 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold"
                >
                  Save Controls
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MANUAL CLOSE MODAL */}
      {positionToClose && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-zinc-900 border border-zinc-800 rounded-xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800">
              <h3 className="text-sm font-bold text-white flex items-center space-x-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                <span>Close on Alpaca Paper: {positionToClose.contract}</span>
              </h3>
              <button
                onClick={() => setPositionToClose(null)}
                className="text-zinc-400 hover:text-white"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleConfirmManualClose} className="space-y-4 text-xs">
              <div className="bg-zinc-950 p-3 rounded-lg border border-zinc-800 space-y-1">
                <div className="flex justify-between text-zinc-400">
                  <span>Entry Premium:</span>
                  <span className="font-mono text-white">${positionToClose.entryPremiumPerContract.toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-zinc-400">
                  <span>Current Mark Price:</span>
                  <span className="font-mono text-emerald-400">${positionToClose.currentPremiumPerContract.toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-zinc-400">
                  <span>Unrealized P&amp;L:</span>
                  <span className={`font-mono font-bold ${positionToClose.unrealizedPnL >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {positionToClose.unrealizedPnL >= 0 ? '+' : ''}${positionToClose.unrealizedPnL.toFixed(2)} ({positionToClose.unrealizedPnLPercent}%)
                  </span>
                </div>
              </div>

              <div>
                <label className="block text-zinc-300 font-medium mb-1">Exit Reason / Notes:</label>
                <input
                  type="text"
                  value={closeReason}
                  onChange={(e) => setCloseReason(e.target.value)}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg p-2 text-white"
                />
              </div>

              <div className="flex justify-end space-x-2 pt-3 border-t border-zinc-800">
                <button
                  type="button"
                  onClick={() => setPositionToClose(null)}
                  className="px-4 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold"
                >
                  Confirm Close on Alpaca Paper
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
