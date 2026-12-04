/**
 * Pure Logic Engine for the Automated Options Portfolio & Premium Harvesting Bot
 * 
 * Uses strictly real market OHLCV feeds and real executed/closed user & bot trades.
 * Integrated with TradingWarz Price Action & Fibonacci Golden Zone Confluence Architecture
 * Includes Continual Learning / Active Memory for Autonomous Strike Calibration and Theta Management
 */

import { OPTIONS_COMMISSION_PER_CONTRACT_MAX } from './optionsCommissionPolicy.ts';

export { OPTIONS_COMMISSION_PER_CONTRACT_MAX } from './optionsCommissionPolicy.ts';

export interface OptionsTradeRecord {
  id: string;
  date: string;
  ticker: string;
  boughtSold: 'Sold' | 'Bought';
  contract: string;
  strike: number;
  optionType: 'PUT' | 'CALL';
  expiration: string;
  expirationDateStr: string;
  profitDollars: number;
  profitPercent: number;
  status: 'Open' | 'Closed';
  outcomeReason: 'Expired Worthless' | 'Early Take-Profit' | 'Break Even' | 'Order Error' | string;
  underlyingPriceAtEntry: number;
  strikeDistancePercent: number;
  delta: number;
  thetaPerDay: number;
  greeksAvailable?: boolean;
  underlyingReferenceAvailable?: boolean;
  tradingWarzPattern?: string;
  goldenZoneSupportLevel: number;
  whyOpenedThesis: string;
  session?: MarketRegimeType;
  entryMarketContext?: EntryMarketContext | null;
}

import {
  TradingWarzAnalysis,
  analyzeTradingWarzSetup,
  CandleOHLC,
} from './tradingWarzEngine.ts';
import { calculateBlackScholesGreeks } from './cboeOptionsEngine.ts';
import { getTradeExecutionRegime, MarketRegimeType } from './marketSession.ts';
import { escapeCsvCell } from './csvExport.ts';
import type { MarketHealthReport } from './marketHealthEngine.ts';
import {
  backfillEntryMarketContextFromHistory,
  lookupEntryMarketContextSnapshot,
  type EntryMarketContext,
} from './entryMarketContext.ts';
import {
  recomputeRegimeMatrix,
  type RegimePerformanceStat,
  type TradeEpisode,
} from './activeLearningEngine.ts';
import { evaluateVerticalCreditSpreadOrderRisk } from './portfolioRiskEngine.ts';

export interface OptionsPosition {
  id: string;
  ticker: string; // e.g. 'SPY', 'QQQ', 'IWM', 'AAPL'
  contract: string; // OCC symbol or formatted contract e.g. "SPY261218P00560000"
  boughtSold: 'Sold' | 'Bought';
  optionType: 'PUT' | 'CALL';
  strike: number;
  entryDate: string;
  expirationDateStr: string;
  expirationLabel: string;
  dteDaysRemaining: number;
  contractsCount: number;
  entryPremiumPerContract: number; // Credit collected per share/unit
  currentPremiumPerContract: number; // Current mark-to-market cost to buy back
  totalPremiumCollected: number; // Total cash credit banked at entry
  /**
   * Commission rate snapshotted at entry. A later change of the account rate
   * prices new positions only; it must not re-tax legs already executed.
   * Optional because positions synced from the broker carry no local entry.
   */
  entryCommissionPerContract?: number;
  underlyingPriceAtEntry: number;
  underlyingCurrentPrice: number;
  strikeDistancePercent: number; // % Out-of-the-money
  delta: number; // e.g. -0.11
  greeksAvailable?: boolean;
  underlyingReferenceAvailable?: boolean;
  gamma: number;
  dailyTheta: number; // $ earned per day via time decay
  vega: number;
  ivRankPercent: number;
  unrealizedPnL: number;
  unrealizedPnLPercent: number;
  profitTargetPercent: number; // e.g. 75%
  status: 'Open' | 'Closed';
  tradingWarzPattern?: string;
  goldenZoneSupportLevel: number;
  setupGrade: 'A+' | 'A' | 'B' | 'NEUTRAL';
  whyOpenedThesis: string;
  executionSession?: MarketRegimeType;
}

export interface OptionsTradeLog {
  id: string;
  timestamp: string;
  positionId: string;
  contract: string;
  action:
    | 'BUY_TO_OPEN'
    | 'SELL_TO_CLOSE'
    | 'SELL_TO_OPEN'
    | 'BUY_TO_CLOSE'
    | 'UNKNOWN'
    | 'EXPIRED_WORTHLESS'
    | 'EXPIRED_ITM_ASSIGNED'
    | 'EXPIRED_ITM_EXERCISED'
    | 'ROLL_POSITION'
    | 'BREAKEVEN_EXIT';
  contracts: number;
  premium: number;
  realizedPnL?: number;
  realizedPnLPercent?: number;
  reason: string;
  session?: MarketRegimeType;
}

export interface OptionsTradeEpisode {
  id: string;
  timestamp: string;
  contract: string;
  strategy: string;
  delta: number;
  dte: number;
  tradingWarzPattern: string;
  pnl: number;
  pnlPercent: number;
  outcome: 'WIN' | 'BREAKEVEN' | 'LOSS';
  entryMarketContext?: EntryMarketContext | null;
  reflectionCritique: string;
  learnedRule: string;
  synapticWeightDelta: number;
}

export interface OptionsActiveMemoryState {
  version: string;
  episodes: OptionsTradeEpisode[];
  learnedRules: string[];
  regimeStats?: Record<string, RegimePerformanceStat>;
  calibratedMaxDelta: number; // e.g. 0.12 (dynamic based on market volatility)
  calibratedProfitTakePct: number; // e.g. 75%
  minGoldenZoneDistancePct: number; // e.g. 3.0%
  totalThetaHarvested: number;
  learningIterations: number;
  lastUpdated: string;
}

export type OptionsBotStrategyMode = 'SELL_PUT' | 'CREDIT_SPREAD' | 'BUY_LONG' | 'BOTH';

export interface OptionCandidateFunnelDiagnostic {
  symbol: string;
  spotPrice: number | null;
  patternLabel: string;
  setupGrade: 'A+' | 'A' | 'B' | 'NEUTRAL';
  direction: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  structuralRegime: string;
  hv30Pct: number | null;
  vrpSpreadPct: number | null;
  calibratedDteLabel: string;
  modeEvaluated: string;
  selectedContract?: string;
  maxLossPctEquity?: number | null;
  outcome: 'SUBMITTED' | 'ELIGIBLE' | 'SKIPPED' | 'ERROR';
  reason: string;
}

export interface OptionsPortfolioAccount {
  startingBalance: number;
  cash: number;
  equity: number;
  totalRealizedIncome: number;
  unrealizedPnL: number;
  dailyThetaIncome: number;
  dailyThetaAvailable?: boolean;
  positions: OptionsPosition[];
  tradeHistory: OptionsTradeRecord[];
  legacyHistory: OptionsTradeRecord[];
  sessionLogs: OptionsTradeLog[];
  isAutoPilotActive: boolean;
  targetDelta: number; // 0.08 to 0.16
  profitTakePercent: number; // 60% to 90%
  minDte: number; // 4 to 14 days
  /** Dynamically calibrates target DTE window from live IV Rank / VRP when true (default true). */
  useDynamicDteCalibration?: boolean;
  maxOpenPositions: number; // default 2
  /** Strategy mode: Short Put ('SELL_PUT'), Defined-Risk Vertical Spread ('CREDIT_SPREAD'), Long Call/Put ('BUY_LONG'), or adaptive all ('BOTH'). */
  optionStrategyMode?: OptionsBotStrategyMode;
  /** Broker commission per contract per execution leg; defaults to 0.65. */
  commissionPerContract?: number;
  tradingWarzStrictFilter: boolean;
  lastUpdated: string;
  activeMemory: OptionsActiveMemoryState;
}

export interface OptionsPortfolioStats {
  startingBalance: number;
  currentEquity: number;
  cashBalance: number;
  totalRealizedIncome: number;
  unrealizedPnL: number;
  dailyThetaIncome: number;
  dailyThetaAvailable: boolean;
  netDeltaExposureAvailable: boolean;
  openPositionsCount: number;
  totalTradesCount: number;
  winningTradesCount: number;
  losingTradesCount: number;
  breakEvenTradesCount: number;
  winRatePercent: number;
  profitFactor: number;
  averageWin: number;
  averageLoss: number;
  income2026: number;
  income2025: number;
  netDeltaExposure: number;
  annualizedRunRateDollars: number;
}

const STORAGE_KEY = 'rich_sp500_options_portfolio_v1';

/**
 * Broker commission charged per contract on each execution leg.
 *
 * A round trip pays it twice (open + close); a contract held to expiration pays
 * it once, because exercise/assignment is not a commissioned trade. Without it
 * the premium-harvesting edge is overstated on exactly the short-DTE trades the
 * strategy favours, where the credit is small. Commissions are settled against
 * realized P&L when the position closes.
 */
export const OPTIONS_COMMISSION_PER_CONTRACT = 0.65;

/**
 * Resolves a usable commission rate.
 *
 * Accounts may override the default (some brokers charge $0, others $1.30 per
 * contract). An empty or unusable input keeps the previous rate (or the
 * default) instead of silently becoming a commission-free broker; an explicit
 * 0 stays 0, because that is a real fee schedule. Anything above the field's
 * advertised maximum is clamped to it, so the input never promises a limit the
 * save path ignores.
 */
export function resolveOptionsCommissionPerContract(
  value: unknown,
  fallback: number = OPTIONS_COMMISSION_PER_CONTRACT,
): number {
  const candidate = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (Number.isFinite(candidate) && candidate >= 0) {
    return Math.min(candidate, OPTIONS_COMMISSION_PER_CONTRACT_MAX);
  }
  const previous = Number(fallback);
  if (Number.isFinite(previous) && previous >= 0) {
    return Math.min(previous, OPTIONS_COMMISSION_PER_CONTRACT_MAX);
  }
  return OPTIONS_COMMISSION_PER_CONTRACT;
}

/** Commission for the execution legs of one exit at the account's own rate. */
export function optionsLegCommission(
  contracts: number,
  commissionPerContract?: number,
): number {
  const count = Math.abs(Number(contracts));
  if (!Number.isFinite(count) || count <= 0) return 0;
  return Number((count * resolveOptionsCommissionPerContract(commissionPerContract)).toFixed(2));
}

let optionsIdSeq = 0;

function makeUniquePortfolioId(prefix: string): string {
  optionsIdSeq += 1;
  return `${prefix}-${Date.now()}-${optionsIdSeq}`;
}

function deduplicateEntityIds<T extends { id?: string }>(
  items: T[],
  fallbackPrefix: string,
  sharedSeen?: Set<string>
): { items: T[]; changed: boolean } {
  const seen = sharedSeen ?? new Set<string>();
  let changed = false;
  const normalized = items.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      changed = true;
      return item;
    }
    const rawId =
      typeof item.id === 'string' && item.id.trim().length > 0
        ? item.id
        : `${fallbackPrefix}-${idx + 1}`;
    if (seen.has(rawId)) {
      let candidate = `${rawId}-dup-${idx + 1}`;
      let suffix = 2;
      while (seen.has(candidate)) {
        candidate = `${rawId}-dup-${idx + 1}-${suffix}`;
        suffix += 1;
      }
      seen.add(candidate);
      changed = true;
      return { ...item, id: candidate };
    }
    if (rawId !== item.id) {
      changed = true;
    }
    seen.add(rawId);
    return rawId === item.id ? item : { ...item, id: rawId };
  });
  return { items: normalized, changed };
}

/**
 * Synthesizes epistemic memory episodes from real closed options trade records.
 */
export function synthesizeOptionsEpisodesFromHistory(
  tradeHistory: OptionsTradeRecord[],
  marketHealth?: MarketHealthReport | null
): OptionsTradeEpisode[] {
  return tradeHistory.map((trade, idx) => {
    const isBreakEven = trade.outcomeReason === 'Break Even' || Math.abs(trade.profitDollars) < 0.5;
    const isError = trade.outcomeReason === 'Order Error';
    const isLoss = isError || (!isBreakEven && trade.profitDollars < 0);

    const outcome: OptionsTradeEpisode['outcome'] = isLoss ? 'LOSS' : isBreakEven ? 'BREAKEVEN' : 'WIN';
    const pattern = trade.tradingWarzPattern || 'GOLDEN_ZONE_BOUNCE';
    const patternLabel = pattern.replace(/_/g, ' ');
    const entryCtx: EntryMarketContext | null =
      trade.entryMarketContext ||
      lookupEntryMarketContextSnapshot({ symbol: trade.contract, entryDate: trade.date }) ||
      (marketHealth
        ? backfillEntryMarketContextFromHistory(trade.date, marketHealth, { assetMode: 'OPTIONS' })
        : null);
    const ctxTag = entryCtx ? ` [Entry: ${entryCtx.sentimentLabel}, VIX ${entryCtx.vix?.toFixed(1) ?? 'N/A'}]` : '';

    let reflectionCritique = '';
    let learnedRule = '';
    let synapticWeightDelta = 0;
    const isLongTrade = trade.boughtSold === 'Bought';
    const isLongPut = isLongTrade && trade.optionType === 'PUT';
    const tradeStrategyLabel = isLongTrade
      ? (trade.optionType === 'CALL' ? `Long Call Momentum (${patternLabel})` : `Long Put Hedge (${patternLabel})`)
      : `Cash-Secured Short Put (${patternLabel})`;
    const parsedEntryMs = Date.parse(`${String(trade.date || '').slice(0, 10)}T00:00:00Z`);
    const parsedExpMs = Date.parse(`${String(trade.expirationDateStr || '').slice(0, 10)}T00:00:00Z`);
    const computedDte =
      Number.isFinite(parsedEntryMs) && Number.isFinite(parsedExpMs)
        ? Math.max(1, Math.min(90, Math.round((parsedExpMs - parsedEntryMs) / 86_400_000)))
        : 7;

    if (outcome === 'WIN') {
      synapticWeightDelta = Math.min(0.25, Number((0.05 + (trade.profitPercent / 100) * 0.10).toFixed(3)));
      if (trade.outcomeReason === 'Expired Worthless') {
        reflectionCritique = `Held ${trade.contract} to expiration OTM; the option expired worthless and the full premium (+${trade.profitDollars.toFixed(2)}) was retained.${ctxTag}`;
        learnedRule = entryCtx
          ? `[${entryCtx.sentimentLabel}] TradingWarz ${patternLabel} short puts at Delta ≤ ${trade.delta} expired worthless in ${entryCtx.sentimentLabel}.`
          : `TradingWarz ${patternLabel} setups at Delta ≤ ${trade.delta} expired OTM; full premium capture is only recorded when intrinsic value is zero.`;
      } else if (String(trade.outcomeReason).startsWith('Expired ITM')) {
        reflectionCritique = `The option expired ITM and was assigned/exercised; after intrinsic settlement, net P&L was +${trade.profitDollars.toFixed(2)} (${trade.profitPercent.toFixed(1)}% of premium at risk).${ctxTag}`;
        learnedRule = `Treat ITM expiration as assignment/exercise with intrinsic-value settlement; never classify it as a 100% premium win.`;
      } else if (isLongTrade) {
        reflectionCritique = `Captured +${trade.profitPercent}% directional gain on ${isLongPut ? 'Long Put' : 'Long Call'} ${trade.contract} (+$${trade.profitDollars.toFixed(2)}) with strictly bounded debit risk.${ctxTag}`;
        learnedRule = entryCtx
          ? `[${entryCtx.sentimentLabel}] Directional ${trade.optionType} momentum entries aligned with TradingWarz ${patternLabel} delivered positive convexity.`
          : `Directional ${trade.optionType} entries work best when cheap IV aligns with TradingWarz breakout compression.`;
      } else {
        reflectionCritique = `Executed disciplined early profit-take (${trade.profitPercent}%) on ${trade.contract}, banking +${trade.profitDollars.toFixed(2)} within weekly cycle and liberating collateral.${ctxTag}`;
        learnedRule = entryCtx
          ? `[${entryCtx.sentimentLabel}] Early 60–85% profit take on ${trade.ticker} short options preserved the theta edge.`
          : `Early profit-taking locks in gains while reducing the residual gamma risk into expiration.`;
      }
    } else if (outcome === 'BREAKEVEN') {
      synapticWeightDelta = +0.02; // Capital preservation positive reinforcement
      reflectionCritique = `The option exited with near-zero realized P&L on ${trade.contract} (${trade.profitDollars.toFixed(2)}); no win or loss was attributed.${ctxTag}`;
      learnedRule = `Classify a trade as breakeven only when the realized P&L is within the configured tolerance.`;
    } else {
      synapticWeightDelta = -0.15;
      reflectionCritique = String(trade.outcomeReason).startsWith('Expired ITM')
        ? `The option expired ITM and assignment/exercise intrinsic value exceeded the premium; realized loss was -${Math.abs(trade.profitDollars).toFixed(2)} (${trade.profitPercent.toFixed(1)}% of premium at risk).${ctxTag}`
        : `Realized options loss on ${trade.contract}: -${Math.abs(trade.profitDollars).toFixed(2)}. The observed loss, not an assumed expiry win, was used for learning.${ctxTag}`;
      learnedRule = String(trade.outcomeReason).startsWith('Expired ITM')
        ? `Reassess strike distance and tail-risk limits; a short option can lose more than its entire premium at expiration.`
        : isLongTrade
        ? `Enforce strict -45% stop-loss and 2-DTE exit on Long ${trade.optionType}s to prevent theta decay erosion.`
        : `Use realized broker or intrinsic-settlement P&L for options learning and enforce defensive -175% / strike-test exits.`;
    }

    return {
      id: `opt-ep-hist-${idx + 1}`,
      timestamp: trade.date,
      contract: trade.contract,
      strategy: tradeStrategyLabel,
      delta: trade.delta,
      dte: computedDte,
      tradingWarzPattern: patternLabel,
      pnl: trade.profitDollars,
      pnlPercent: trade.profitPercent,
      outcome,
      entryMarketContext: entryCtx,
      reflectionCritique,
      learnedRule,
      synapticWeightDelta,
    };
  });
}

/**
 * Initializes clean default options portfolio with requested starting capital and zero synthetic trades.
 */
export function initDefaultOptionsPortfolio(startingCapital: number = 2000): OptionsPortfolioAccount {
  const defaultMemory: OptionsActiveMemoryState = {
    version: '2.0.0-finrl-options',
    episodes: [],
    learnedRules: [
      'Maintain Put Delta strictly between 0.08 and 0.14 for 86-94% theoretical probability of profit.',
      'Place short strikes strictly below the TradingWarz 61.8% Fibonacci Golden Zone and beneath the Mother Bar swing low.',
      'Auto-close options when 65% - 85% of total premium is captured early rather than taking tail gamma risk into expiry.',
      'If market conditions trigger VIX expansion (>22), widen strike distance to at least 4.5% OTM.',
      'On rapid market sell-offs testing strike within 1.0%, execute defensive break-even exit per Rule 4 to protect 100% of collateral.',
    ],
    calibratedMaxDelta: 0.12,
    calibratedProfitTakePct: 75.0,
    minGoldenZoneDistancePct: 3.2,
    totalThetaHarvested: 0,
    learningIterations: 0,
    lastUpdated: new Date().toISOString(),
  };

  return {
    startingBalance: startingCapital,
    cash: Number(startingCapital.toFixed(2)),
    equity: Number(startingCapital.toFixed(2)),
    totalRealizedIncome: 0,
    unrealizedPnL: 0,
    dailyThetaIncome: 0,
    positions: [],
    tradeHistory: [],
    legacyHistory: [],
    sessionLogs: [],
    isAutoPilotActive: false,
    targetDelta: 0.12,
    profitTakePercent: 75.0,
    minDte: 5,
    useDynamicDteCalibration: true,
    maxOpenPositions: 2,
    optionStrategyMode: 'BOTH',
    commissionPerContract: OPTIONS_COMMISSION_PER_CONTRACT,
    tradingWarzStrictFilter: true,
    lastUpdated: new Date().toISOString(),
    activeMemory: defaultMemory,
  };
}

/**
 * Re-runs continual learning synthesis strictly over genuine executed trade records in the portfolio.
 */
export function relearnOptionsMemoryFromHistory(
  account: OptionsPortfolioAccount,
  marketHealth?: MarketHealthReport | null
): OptionsPortfolioAccount {
  const historyToUse = [
    ...(account.tradeHistory || []),
    ...(account.legacyHistory || []),
  ];
  const allEpisodes = synthesizeOptionsEpisodesFromHistory(historyToUse, marketHealth);

  const syntheticForMatrix: TradeEpisode[] = allEpisodes.map((ep, idx) => {
    const srcTrade = historyToUse[idx];
    const isLongPut = srcTrade?.boughtSold === 'Bought' && srcTrade?.optionType === 'PUT';
    return {
      id: ep.id,
      timestamp: ep.timestamp,
      symbol: ep.contract,
      companyName: ep.contract,
      setupType: ep.tradingWarzPattern || 'GOLDEN ZONE PUT',
      direction: isLongPut ? 'BEARISH' : 'BULLISH',
      assetMode: 'OPTIONS',
      entryPrice: 1,
      exitPrice: 1,
      pnl: ep.pnl,
      pnlPercent: ep.pnlPercent,
      realizedR: ep.pnl >= 0 ? Math.min(3, ep.pnlPercent / 35) : Math.max(-3, ep.pnlPercent / 35),
      outcome: ep.outcome,
      qualityScore: 80,
      atrPercent: 2.0,
      entryMarketContext: ep.entryMarketContext ?? null,
      reflectionCritique: ep.reflectionCritique,
      learnedRule: ep.learnedRule,
      synapticWeightDelta: ep.synapticWeightDelta,
    };
  });
  const regimeStats = recomputeRegimeMatrix(syntheticForMatrix, { assetMode: 'OPTIONS' });

  // Calibrate Short-Put delta ONLY from short-put trades (so directional long options don't artificially suppress delta to 0.08)
  // and smooth with Bayesian K=2 prior at 90% expected win rate once n >= 3.
  const shortPutIndices = historyToUse
    .map((t, i) => ({ t, ep: allEpisodes[i] }))
    .filter((item) => item.t?.boughtSold !== 'Bought');
  const shortPutWins = shortPutIndices.filter((item) => item.ep?.outcome === 'WIN').length;
  const smoothedShortWinRate =
    shortPutIndices.length >= 3
      ? ((shortPutWins + 2 * 0.90) / (shortPutIndices.length + 2)) * 100
      : 100;

  let calibratedMaxDelta = 0.12;
  if (smoothedShortWinRate >= 93.0) {
    calibratedMaxDelta = 0.12;
  } else if (smoothedShortWinRate >= 86.0) {
    calibratedMaxDelta = 0.10;
  } else {
    calibratedMaxDelta = 0.08;
  }

  // Empirical profit-take target calibration from realized winning captures (clamped [60%, 85%])
  const winningShortCaptures = shortPutIndices
    .filter((item) => item.ep?.outcome === 'WIN' && Number.isFinite(item.ep.pnlPercent) && item.ep.pnlPercent > 0)
    .map((item) => Math.min(95, Math.max(40, item.ep.pnlPercent)))
    .sort((a, b) => a - b);
  const winningAllCaptures = allEpisodes
    .filter((ep) => ep.outcome === 'WIN' && Number.isFinite(ep.pnlPercent) && ep.pnlPercent > 0)
    .map((ep) => Math.min(95, Math.max(40, ep.pnlPercent)))
    .sort((a, b) => a - b);
  const capturePool = winningShortCaptures.length >= 3 ? winningShortCaptures : winningAllCaptures;
  let calibratedProfitTakePct = 75.0;
  if (capturePool.length >= 3) {
    const mid = Math.floor(capturePool.length / 2);
    const medianCapture = capturePool[mid];
    calibratedProfitTakePct = Number(Math.max(60, Math.min(85, medianCapture)).toFixed(1));
  }

  const longTradeItems = historyToUse
    .map((t, i) => ({ t, ep: allEpisodes[i] }))
    .filter((item) => item.t?.boughtSold === 'Bought');
  const longInsight =
    longTradeItems.length > 0
      ? (() => {
          const longWins = longTradeItems.filter((item) => item.ep?.outcome === 'WIN').length;
          const longPnl = longTradeItems.reduce((sum, item) => sum + (item.ep?.pnl || 0), 0);
          return `[LONG OPTIONS CONVEXITY]: ${longWins}/${longTradeItems.length} wins (${
            longPnl >= 0 ? '+' : '-'
          }$${Math.abs(longPnl).toFixed(0)} net) evaluated separately from Short Put Delta cap.`;
        })()
      : null;

  const totalThetaHarvested = historyToUse.reduce((sum, t) => sum + (t.profitDollars || 0), 0);

  const regimeRuleInsights = Object.values(regimeStats)
    .filter((r) => r.axis === 'SENTIMENT' && r.tradesCount >= 2)
    .sort((a, b) => b.shrunkMultiplier - a.shrunkMultiplier)
    .slice(0, 2)
    .map(
      (r) =>
        `[OPTIONS ${r.label}]: ${r.winRate}% WR, ${r.totalPnL >= 0 ? '+' : ''}$${r.totalPnL.toFixed(0)} across ${r.tradesCount} contract(s) (Bayesian ${r.shrunkMultiplier}x).`
    );

  const updatedMemory: OptionsActiveMemoryState = {
    ...account.activeMemory,
    episodes: allEpisodes,
    regimeStats,
    learningIterations: allEpisodes.length,
    calibratedMaxDelta,
    calibratedProfitTakePct,
    totalThetaHarvested: Number(totalThetaHarvested.toFixed(2)),
    lastUpdated: new Date().toISOString(),
    learnedRules: [
      'Maintain Put Delta strictly between 0.08 and 0.14 for 86-94% theoretical probability of profit.',
      'Place short strikes strictly below the TradingWarz 61.8% Fibonacci Golden Zone and beneath the Mother Bar swing low.',
      'Auto-close options when 65% - 85% of total premium is captured early rather than taking tail gamma risk into expiry.',
      'If market conditions trigger VIX expansion (>22), widen strike distance to at least 4.5% OTM.',
      'On rapid market sell-offs testing strike within 1.0%, execute defensive break-even exit per Rule 4 to protect 100% of collateral.',
      ...(longInsight ? [longInsight] : []),
      ...regimeRuleInsights,
    ],
  };

  const updatedAccount: OptionsPortfolioAccount = {
    ...account,
    activeMemory: updatedMemory,
    lastUpdated: new Date().toISOString(),
  };

  saveOptionsPortfolio(updatedAccount);
  return updatedAccount;
}

/**
 * Exports Active Memory bank in JSON format for external quantitative research
 */
export function exportOptionsMemoryJSON(memory: OptionsActiveMemoryState): string {
  return JSON.stringify(memory, null, 2);
}

/**
 * Calculates complete options portfolio performance statistics
 */
export function calculateOptionsStats(account: OptionsPortfolioAccount): OptionsPortfolioStats {
  const startingBalance = Math.max(0, Number.isFinite(account.startingBalance) ? account.startingBalance : 0);
  const unrealizedPnL = account.positions.reduce((sum, p) => sum + p.unrealizedPnL, 0);
  const currentEquity = account.equity !== undefined && account.equity > 0
    ? Number(account.equity.toFixed(2))
    : Number(Math.max(0, startingBalance + account.totalRealizedIncome + unrealizedPnL).toFixed(2));
  const totalRealizedIncome = account.totalRealizedIncome;

  const closedTrades = (account.tradeHistory || []).filter((t) => t.status === 'Closed');
  let winningTradesCount = 0;
  let losingTradesCount = 0;
  let breakEvenTradesCount = 0;
  let grossWins = 0;
  let grossLosses = 0;
  let income2026 = 0;
  let income2025 = 0;

  closedTrades.forEach((t) => {
    const pnl = t.profitDollars;
    if (t.date.startsWith('2026')) {
      income2026 += pnl;
    } else {
      income2025 += pnl;
    }

    if (t.outcomeReason === 'Break Even' || Math.abs(pnl) < 1.0) {
      breakEvenTradesCount++;
    } else if (pnl > 0) {
      winningTradesCount++;
      grossWins += pnl;
    } else {
      losingTradesCount++;
      grossLosses += Math.abs(pnl);
    }
  });

  const totalTradesCount = closedTrades.length;
  // Options Win Rate including profitable and breakeven capital-preserving exits
  const effectiveWins = winningTradesCount + breakEvenTradesCount;
  const winRatePercent = totalTradesCount > 0 ? Number(((effectiveWins / totalTradesCount) * 100).toFixed(1)) : 0.0;
  const profitFactor = grossLosses > 0 ? Number((grossWins / grossLosses).toFixed(2)) : grossWins > 0 ? 99.0 : 0.0;
  const averageWin = winningTradesCount > 0 ? Number((grossWins / winningTradesCount).toFixed(2)) : 0.00;
  const averageLoss = losingTradesCount > 0 ? Number((grossLosses / losingTradesCount).toFixed(2)) : 0.00;

  const greeksAvailable = account.dailyThetaAvailable ??
    account.positions.every(position => position.greeksAvailable !== false);
  const dailyThetaIncome = greeksAvailable
    ? account.positions.reduce((sum, position) => sum + position.dailyTheta, 0)
    : 0;
  const netDeltaExposure = greeksAvailable
    ? Number(account.positions.reduce((sum, position) =>
        sum + position.delta * position.contractsCount, 0).toFixed(2))
    : 0;

  // Annualized rate based on 2026 harvesting velocity
  const annualizedRunRateDollars = Number((income2026 * 1.25).toFixed(2));

  return {
    startingBalance,
    currentEquity: Number(currentEquity.toFixed(2)),
    cashBalance: Number(account.cash.toFixed(2)),
    totalRealizedIncome: Number(totalRealizedIncome.toFixed(2)),
    unrealizedPnL: Number(unrealizedPnL.toFixed(2)),
    dailyThetaIncome: Number(dailyThetaIncome.toFixed(2)),
    dailyThetaAvailable: greeksAvailable,
    netDeltaExposureAvailable: greeksAvailable,
    openPositionsCount: account.positions.length,
    totalTradesCount,
    winningTradesCount,
    losingTradesCount,
    breakEvenTradesCount,
    winRatePercent,
    profitFactor,
    averageWin,
    averageLoss,
    income2026: Number(income2026.toFixed(2)),
    income2025: Number(income2025.toFixed(2)),
    netDeltaExposure,
    annualizedRunRateDollars,
  };
}

/**
 * Autonomous Options Cycle Engine:
 * 1. Mark to market open options positions
 * 2. Auto-take profit when profit target (e.g. 70-85%) is hit (Buy to close)
 * 3. Expire worthless if 0 DTE remaining (100% gain)
 * 4. Scan Alpaca-tradable US equity/ETF options (SPY, QQQ, IWM, AAPL, NVDA, MSFT)
 * 5. Evaluate OTM Puts with 0.08 - 0.14 Delta beneath TradingWarz 61.8% Golden Zone
 * 6. Update Active Memory brain
 */
export function processOptionsAutonomousCycle(
  account: OptionsPortfolioAccount,
  marketItems: Array<{
    symbol: string;
    currentPrice: number;
    candles?: CandleOHLC[];
  }>,
  allowExtendedHours: boolean = true
): { updatedAccount: OptionsPortfolioAccount; actionsTaken: OptionsTradeLog[] } {
  if (!account.isAutoPilotActive) {
    return { updatedAccount: account, actionsTaken: [] };
  }

  let updatedCash = account.cash;
  let updatedRealizedIncome = account.totalRealizedIncome;
  const updatedPositions: OptionsPosition[] = [];
  const nextTradeHistory: OptionsTradeRecord[] = [...(account.tradeHistory || [])];
  const newLogs: OptionsTradeLog[] = [];
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const timeStr = `${dateStr} ${now.toTimeString().slice(0, 5)}`;

  let activeMemory: OptionsActiveMemoryState = {
    ...account.activeMemory,
    episodes: [...(account.activeMemory?.episodes || [])],
  };

  // 1. UPDATE EXISTING OPEN OPTIONS & EVALUATE EXITS
  for (const pos of account.positions) {
    const market = marketItems.find((m) => m.symbol === pos.ticker);
    const underlyingPrice = market ? market.currentPrice : pos.underlyingCurrentPrice;

    const nextDte = Math.max(0, pos.dteDaysRemaining - 1);
    const multiplier = 100;
    const ivDec = Math.max(0.12, (pos.ivRankPercent || 20) / 100);
    const bsReprice = nextDte === 0
      ? {
          price: pos.optionType === 'PUT'
            ? Math.max(0, pos.strike - underlyingPrice)
            : Math.max(0, underlyingPrice - pos.strike),
        }
      : calculateBlackScholesGreeks(underlyingPrice, pos.strike, nextDte / 365, 0.045, ivDec, pos.optionType);
    // At expiration the option mark is exactly intrinsic value; do not retain
    // the non-expiry $0.05 pricing floor for an OTM contract.
    const decayedPremium = nextDte === 0
      ? Number(bsReprice.price.toFixed(2))
      : Math.max(0.05, Number(bsReprice.price.toFixed(2)));
    const pnlPerShare = pos.boughtSold === 'Sold'
      ? pos.entryPremiumPerContract - decayedPremium
      : decayedPremium - pos.entryPremiumPerContract;
    const unrealizedPnL = pnlPerShare * pos.contractsCount * multiplier;
    const profitPct = (pnlPerShare / Math.max(0.01, pos.entryPremiumPerContract)) * 100;

    let posCopy: OptionsPosition = {
      ...pos,
      underlyingCurrentPrice: underlyingPrice,
      currentPremiumPerContract: decayedPremium,
      unrealizedPnL: Number(unrealizedPnL.toFixed(2)),
      unrealizedPnLPercent: Number(profitPct.toFixed(2)),
      dteDaysRemaining: nextDte,
    };

    // Check Take-Profit Condition (e.g. >= 70% or 75% profit captured)
    if (profitPct >= pos.profitTargetPercent || posCopy.dteDaysRemaining === 0) {
      const isExpired = posCopy.dteDaysRemaining === 0;
      const intrinsicValue = pos.optionType === 'PUT'
        ? Math.max(0, pos.strike - underlyingPrice)
        : Math.max(0, underlyingPrice - pos.strike);
      const premiumAtRisk = pos.entryPremiumPerContract * pos.contractsCount * multiplier;
      const intrinsicSettlement = intrinsicValue * pos.contractsCount * multiplier;
      // Seller P&L = credit - intrinsic liability; buyer P&L is the inverse.
      // This is the expiry economic P&L. Share inventory created by assignment
      // is intentionally not fabricated in this options-only simulator.
      const expiryPnL = pos.boughtSold === 'Sold'
        ? premiumAtRisk - intrinsicSettlement
        : intrinsicSettlement - premiumAtRisk;
      // An expiry has a single commissioned leg (the entry); an early take-profit
      // pays the entry leg plus the buy-to-close leg.
      const commissionLegs = isExpired ? 1 : 2;
      // The entry leg was executed at the rate snapshotted when the position
      // opened, so a later settings change must not re-price it.
      const commissions = optionsLegCommission(
        pos.contractsCount * commissionLegs,
        pos.entryCommissionPerContract ?? account.commissionPerContract,
      );
      const grossPnL = isExpired
        ? Number(expiryPnL.toFixed(2))
        : Number(unrealizedPnL.toFixed(2));
      const finalPnL = Number((grossPnL - commissions).toFixed(2));
      const finalProfitPct = Number(
        ((finalPnL / Math.max(0.01, premiumAtRisk)) * 100).toFixed(1)
      );

      updatedCash += finalPnL;
      updatedRealizedIncome += finalPnL;

      const outcomeReason: OptionsTradeRecord['outcomeReason'] = !isExpired
        ? 'Early Take-Profit'
        : intrinsicValue <= 0
          ? 'Expired Worthless'
          : pos.boughtSold === 'Sold'
            ? 'Expired ITM / Assigned'
            : 'Expired ITM / Exercised';

      const exitRegime = getTradeExecutionRegime(pos.ticker, now).regime;

      // Log trade record
      const closedRecord: OptionsTradeRecord = {
        id: makeUniquePortfolioId('rich-opt-live'),
        date: dateStr,
        ticker: pos.ticker,
        boughtSold: pos.boughtSold,
        contract: pos.contract,
        strike: pos.strike,
        optionType: pos.optionType,
        expiration: pos.expirationLabel,
        expirationDateStr: pos.expirationDateStr,
        profitDollars: finalPnL,
        profitPercent: finalProfitPct,
        status: 'Closed',
        outcomeReason,
        underlyingPriceAtEntry: pos.underlyingPriceAtEntry,
        strikeDistancePercent: pos.strikeDistancePercent,
        delta: Math.abs(pos.delta),
        thetaPerDay: pos.dailyTheta,
        tradingWarzPattern: pos.tradingWarzPattern as any,
        goldenZoneSupportLevel: pos.goldenZoneSupportLevel,
        whyOpenedThesis: isExpired && intrinsicValue > 0
          ? `${outcomeReason}: ${pos.whyOpenedThesis} Intrinsic settlement $ ${intrinsicSettlement.toFixed(2)}; commissions ${commissions.toFixed(2)}; net P&L ${finalPnL.toFixed(2)} (${finalProfitPct}% of premium at risk). The simulator records the economic settlement but does not create underlying share inventory.`
          : `${outcomeReason}: ${pos.whyOpenedThesis} Commissions ${commissions.toFixed(2)}; net P&L ${finalPnL.toFixed(2)} (${finalProfitPct}% of premium at risk).`,
        session: exitRegime,
      };

      nextTradeHistory.unshift(closedRecord);

      newLogs.push({
        id: makeUniquePortfolioId(`log-opt-exit-${pos.ticker}`),
        timestamp: timeStr,
        positionId: pos.id,
        contract: pos.contract,
        action: !isExpired
          ? 'BUY_TO_CLOSE'
          : intrinsicValue <= 0
            ? 'EXPIRED_WORTHLESS'
            : pos.boughtSold === 'Sold'
              ? 'EXPIRED_ITM_ASSIGNED'
              : 'EXPIRED_ITM_EXERCISED',
        contracts: pos.contractsCount,
        premium: decayedPremium,
        realizedPnL: finalPnL,
        realizedPnLPercent: finalProfitPct,
        session: exitRegime,
        reason: isExpired && intrinsicValue > 0
          ? `${outcomeReason} [${exitRegime}] ${pos.contract}: Intrinsic value $ ${intrinsicValue.toFixed(2)} per share; aggregate intrinsic settlement $ ${intrinsicSettlement.toFixed(2)}. Commissions $ ${commissions.toFixed(2)}. Net expiry P&L $ ${finalPnL.toFixed(2)} (${finalProfitPct}% of premium at risk). Underlying assignment/exercise inventory is not represented by this options-only simulator.`
          : `${outcomeReason} [${exitRegime}] ${pos.contract}: Commissions $ ${commissions.toFixed(2)}. Net P&L $ ${finalPnL.toFixed(2)} (${finalProfitPct}% of premium at risk).`,
      });

      // Ingest into Active Memory
      activeMemory.episodes.unshift({
        id: makeUniquePortfolioId('opt-ep'),
        timestamp: dateStr,
        contract: pos.contract,
        strategy: 'S&P 500 Put Harvesting & TradingWarz',
        delta: Math.abs(pos.delta),
        dte: pos.dteDaysRemaining,
        tradingWarzPattern: pos.tradingWarzPattern || 'TradingWarz Confluence',
        pnl: finalPnL,
        pnlPercent: finalProfitPct,
        outcome: Math.abs(finalPnL) < 0.5 ? 'BREAKEVEN' : finalPnL > 0 ? 'WIN' : 'LOSS',
        reflectionCritique: isExpired && intrinsicValue > 0
          ? `${outcomeReason}: intrinsic settlement $ ${intrinsicSettlement.toFixed(2)} versus premium ${pos.boughtSold === 'Sold' ? 'credit' : 'debit'} $ ${premiumAtRisk.toFixed(2)}; net P&L $ ${finalPnL.toFixed(2)}.`
          : `${outcomeReason}: realized P&L $ ${finalPnL.toFixed(2)} on ${pos.contract} during ${exitRegime}.`,
        learnedRule: isExpired && intrinsicValue > 0
          ? 'Model ITM expiration as assignment/exercise with intrinsic-value settlement; it is not an automatic full-premium win.'
          : 'Use the actual realized option P&L and only classify OTM expiry as full premium retention.',
        synapticWeightDelta: Math.abs(finalPnL) < 0.5 ? +0.02 : finalPnL > 0 ? +0.10 : -0.15,
      });
      activeMemory.learningIterations++;
      continue; // Exited, do not keep in open positions
    }

    updatedPositions.push(posCopy);
  }

  // 2. SCAN FOR NEW HARVESTING OPPORTUNITIES IF UNDER MAX OPEN POSITIONS
  const minCashNeeded = 700;

  if (updatedPositions.length < account.maxOpenPositions && updatedCash >= minCashNeeded) {
    const candidates = marketItems.filter((m) =>
      ['SPY', 'QQQ', 'IWM', 'AAPL', 'NVDA', 'MSFT'].includes(m.symbol)
    );
    const openContracts = new Set(updatedPositions.map((p) => p.ticker));

    for (const item of candidates) {
      if (openContracts.has(item.symbol)) continue;
      if (updatedPositions.length >= account.maxOpenPositions) break;

      // Session regime check
      const regimeInfo = getTradeExecutionRegime(item.symbol, now);
      if (!regimeInfo.isOpen && !allowExtendedHours) {
        continue; // Market closed for this asset, wait for next scheduled session
      }

      if (!item.candles || item.candles.length < 5 || !item.currentPrice || item.currentPrice <= 0) {
        continue; // Require real upstream OHLC candles before opening any option position
      }

      const candles: CandleOHLC[] = item.candles;
      const twAnalysis = analyzeTradingWarzSetup(candles, item.currentPrice);

      // Check if setup qualifies under TradingWarz filter (A+ or A grade preferred)
      if (twAnalysis.setupGrade === 'A+' || twAnalysis.setupGrade === 'A' || !account.tradingWarzStrictFilter) {
        const strike = twAnalysis.recommendedPutStrike;
        const multiplier = 100;
        const contracts = 1;

        // Derive annualized volatility from real candle closes (log returns); fallback to ATR-scaled vol if short window
        const validCloses = candles.map((c) => c.close).filter((c) => Number.isFinite(c) && c > 0);
        let sigma = 0.18;
        if (validCloses.length >= 3) {
          const logRets: number[] = [];
          for (let k = 1; k < validCloses.length; k++) {
            logRets.push(Math.log(validCloses[k] / validCloses[k - 1]));
          }
          const mean = logRets.reduce((a, b) => a + b, 0) / logRets.length;
          const variance =
            logRets.reduce((acc, r) => acc + Math.pow(r - mean, 2), 0) / Math.max(1, logRets.length - 1);
          const annVol = Math.sqrt(variance) * Math.sqrt(252);
          if (Number.isFinite(annVol) && annVol > 0.05) {
            sigma = Math.min(1.2, Math.max(0.08, annVol));
          }
        }

        const bsEntry = calculateBlackScholesGreeks(item.currentPrice, strike, 7 / 365, 0.045, sigma, 'PUT');
        const entryPrem = Number(Math.max(0.25, bsEntry.price).toFixed(2));
        const totalCredit = Number((entryPrem * contracts * multiplier).toFixed(2));
        const dailyThetaEarned = Number(Math.abs(bsEntry.greeks.theta * contracts * multiplier).toFixed(2));
        const computedIvPct = Number((sigma * 100).toFixed(1));

        const expDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        const expDateStr = expDate.toISOString().slice(0, 10);
        const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const monthNames = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
        const expLabel = `${dayNames[expDate.getDay()]}, ${expDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}`;
        const contractCode = `${item.symbol} ${String(expDate.getDate()).padStart(2, '0')}${monthNames[expDate.getMonth()]}${String(expDate.getFullYear()).slice(-2)} ${strike} P`;

        const newPos: OptionsPosition = {
          id: makeUniquePortfolioId(`opt-pos-${item.symbol}`),
          ticker: item.symbol,
          contract: contractCode,
          boughtSold: 'Sold',
          optionType: 'PUT',
          strike,
          entryDate: dateStr,
          expirationDateStr: expDateStr,
          expirationLabel: expLabel,
          dteDaysRemaining: 7,
          contractsCount: contracts,
          entryPremiumPerContract: entryPrem,
          currentPremiumPerContract: entryPrem,
          totalPremiumCollected: totalCredit,
          entryCommissionPerContract: resolveOptionsCommissionPerContract(account.commissionPerContract),
          underlyingPriceAtEntry: item.currentPrice,
          underlyingCurrentPrice: item.currentPrice,
          strikeDistancePercent: twAnalysis.strikeDistancePercent,
          delta: Number(bsEntry.greeks.delta.toFixed(4)),
          gamma: Number(bsEntry.greeks.gamma.toFixed(5)),
          dailyTheta: dailyThetaEarned,
          vega: Number((-bsEntry.greeks.vega * contracts * multiplier).toFixed(2)),
          ivRankPercent: computedIvPct,
          unrealizedPnL: 0,
          unrealizedPnLPercent: 0,
          profitTargetPercent: account.profitTakePercent,
          status: 'Open',
          tradingWarzPattern: twAnalysis.patternLabel,
          goldenZoneSupportLevel: twAnalysis.fibLevels.fib618,
          setupGrade: twAnalysis.setupGrade,
          executionSession: regimeInfo.regime,
          whyOpenedThesis: `Sold cash-secured Put ${contractCode} [${regimeInfo.regime}] @ ${bsEntry.greeks.delta.toFixed(2)} Delta (${twAnalysis.probabilityOfProfitPercent}% POP). TradingWarz Setup: ${twAnalysis.patternLabel}. S&P 500 Golden Zone 61.8% floor sits at $${twAnalysis.fibLevels.fib618.toFixed(2)}. Strike $${strike.toFixed(2)} placed safely $${(item.currentPrice - strike).toFixed(2)} (${twAnalysis.strikeDistancePercent}%) below underlying. Daily theta burn: +$${dailyThetaEarned.toFixed(2)}/day.`,
        };

        updatedPositions.push(newPos);
        openContracts.add(item.symbol);

        newLogs.push({
          id: makeUniquePortfolioId(`log-opt-open-${item.symbol}`),
          timestamp: timeStr,
          positionId: newPos.id,
          contract: contractCode,
          action: 'SELL_TO_OPEN',
          contracts,
          premium: entryPrem,
          session: regimeInfo.regime,
          reason: `SELL TO OPEN [${regimeInfo.regime}] ${contracts}x ${contractCode} @ $${entryPrem.toFixed(2)} (Total credit: +$${totalCredit.toFixed(2)}): ${newPos.whyOpenedThesis}`,
        });
      }
    }
  }

  const updatedDailyTheta = updatedPositions.reduce((sum, p) => sum + p.dailyTheta, 0);
  const updatedUnrealized = updatedPositions.reduce((sum, p) => sum + p.unrealizedPnL, 0);
  const updatedEquity = Number((account.startingBalance + updatedRealizedIncome + updatedUnrealized).toFixed(2));

  const updatedAccount: OptionsPortfolioAccount = {
    ...account,
    cash: Number(updatedCash.toFixed(2)),
    equity: updatedEquity,
    totalRealizedIncome: Number(updatedRealizedIncome.toFixed(2)),
    unrealizedPnL: Number(updatedUnrealized.toFixed(2)),
    dailyThetaIncome: Number(updatedDailyTheta.toFixed(2)),
    positions: updatedPositions,
    tradeHistory: nextTradeHistory,
    sessionLogs: [...newLogs, ...account.sessionLogs],
    lastUpdated: now.toISOString(),
    activeMemory,
  };

  saveOptionsPortfolio(updatedAccount);
  return { updatedAccount, actionsTaken: newLogs };
}

/**
 * Manual close or roll override for an option position
 */
export function manualCloseOptionsPosition(
  account: OptionsPortfolioAccount,
  positionId: string,
  buyBackPremium: number,
  reason: string = 'User Manual Buy-To-Close'
): OptionsPortfolioAccount {
  const target = account.positions.find((p) => p.id === positionId);
  if (!target) return account;

  const multiplier = 100;
  const costToClose = buyBackPremium * target.contractsCount * multiplier;
  // A manual close is a round trip: the entry leg and this buy-to-close leg,
  // both at the rate snapshotted when the position opened.
  const commissions = optionsLegCommission(
    target.contractsCount * 2,
    target.entryCommissionPerContract ?? account.commissionPerContract,
  );
  const pnl = Number((target.totalPremiumCollected - costToClose - commissions).toFixed(2));
  // Percentages must describe the same money as profitDollars: net of
  // commissions against the premium at risk, exactly as the autonomous exit
  // path does. A gross premium-capture figure would disagree with the dollars.
  const pnlPct = Number(
    ((pnl / Math.max(0.01, target.totalPremiumCollected)) * 100).toFixed(2)
  );

  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const timeStr = `${dateStr} ${now.toTimeString().slice(0, 5)}`;

  const log: OptionsTradeLog = {
    id: makeUniquePortfolioId(`log-manual-${target.ticker}`),
    timestamp: timeStr,
    positionId: target.id,
    contract: target.contract,
    action: 'BUY_TO_CLOSE',
    contracts: target.contractsCount,
    premium: buyBackPremium,
    realizedPnL: Number(pnl.toFixed(2)),
    realizedPnLPercent: Number(pnlPct.toFixed(2)),
    reason: `MANUAL BUY TO CLOSE ${target.contractsCount}x ${target.contract} @ $${buyBackPremium.toFixed(2)}: Banked ${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)} after $${commissions.toFixed(2)} commissions (${pnlPct.toFixed(1)}%). Reason: ${reason}`,
  };

  const closedRecord: OptionsTradeRecord = {
    id: makeUniquePortfolioId('rich-opt-manual'),
    date: dateStr,
    ticker: target.ticker,
    boughtSold: 'Sold',
    contract: target.contract,
    strike: target.strike,
    optionType: 'PUT',
    expiration: target.expirationLabel,
    expirationDateStr: target.expirationDateStr,
    profitDollars: Number(pnl.toFixed(2)),
    profitPercent: Number(pnlPct.toFixed(1)),
    status: 'Closed',
    outcomeReason: pnlPct <= 0 ? 'Break Even' : 'Early Take-Profit',
    underlyingPriceAtEntry: target.underlyingPriceAtEntry,
    strikeDistancePercent: target.strikeDistancePercent,
    delta: Math.abs(target.delta),
    thetaPerDay: target.dailyTheta,
    tradingWarzPattern: target.tradingWarzPattern as any,
    goldenZoneSupportLevel: target.goldenZoneSupportLevel,
    whyOpenedThesis: `Manual Exit: ${target.whyOpenedThesis} P&L: $${pnl.toFixed(2)} net of $${commissions.toFixed(2)} commissions.`,
  };

  const remainingPositions = account.positions.filter((p) => p.id !== positionId);
  const updatedRealized = account.totalRealizedIncome + pnl;
  const updatedCash = account.cash + pnl;

  const updatedAccount: OptionsPortfolioAccount = {
    ...account,
    cash: Number(updatedCash.toFixed(2)),
    totalRealizedIncome: Number(updatedRealized.toFixed(2)),
    positions: remainingPositions,
    tradeHistory: [closedRecord, ...account.tradeHistory],
    sessionLogs: [log, ...account.sessionLogs],
    lastUpdated: now.toISOString(),
  };

  saveOptionsPortfolio(updatedAccount);
  return updatedAccount;
}

/**
 * Persistence helpers
 */
export function loadOptionsPortfolio(): OptionsPortfolioAccount {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.cash === 'number') {
          let dirty = false;

          // Legacy localStorage must never re-arm an autonomous options bot.
          if (parsed.isAutoPilotActive !== false) {
            parsed.isAutoPilotActive = false;
            dirty = true;
          }

          // Accounts saved before the rate was configurable keep the default.
          const storedCommission = resolveOptionsCommissionPerContract(parsed.commissionPerContract);
          if (parsed.commissionPerContract !== storedCommission) {
            parsed.commissionPerContract = storedCommission;
            dirty = true;
          }

          // Purge any pre-seeded static archive records from earlier sessions
          if (Array.isArray(parsed.legacyHistory) && parsed.legacyHistory.some((t: any) => String(t?.id || '').startsWith('rich-opt-log-'))) {
            parsed.legacyHistory = parsed.legacyHistory.filter(
              (t: any) => !String(t?.id || '').startsWith('rich-opt-log-')
            );
            dirty = true;
          } else if (!Array.isArray(parsed.legacyHistory)) {
            parsed.legacyHistory = [];
            dirty = true;
          }

          if (!Array.isArray(parsed.positions)) {
            parsed.positions = [];
            dirty = true;
          } else if (parsed.positions.some((p: any) => p?.ticker === 'ES' || p?.ticker === 'MES')) {
            parsed.positions = parsed.positions.filter((p: any) => p?.ticker !== 'ES' && p?.ticker !== 'MES');
            dirty = true;
          }

          if (!Array.isArray(parsed.tradeHistory)) {
            parsed.tradeHistory = [];
            dirty = true;
          } else if (
            parsed.tradeHistory.some(
              (t: any) =>
                String(t?.id || '').startsWith('rich-opt-log-') ||
                t?.ticker === 'ES' ||
                t?.ticker === 'MES'
            )
          ) {
            parsed.tradeHistory = parsed.tradeHistory.filter(
              (t: any) =>
                !String(t?.id || '').startsWith('rich-opt-log-') &&
                t?.ticker !== 'ES' &&
                t?.ticker !== 'MES'
            );
            dirty = true;
          }

          if (!Array.isArray(parsed.sessionLogs)) {
            parsed.sessionLogs = [];
            dirty = true;
          }

          if (parsed.activeMemory?.episodes && parsed.activeMemory.episodes.some((ep: any) => String(ep?.id || '').startsWith('opt-ep-hist-'))) {
            parsed.activeMemory.episodes = parsed.activeMemory.episodes.filter(
              (ep: any) => !String(ep?.id || '').startsWith('opt-ep-hist-')
            );
            parsed.activeMemory.learningIterations = parsed.activeMemory.episodes.length;
            parsed.activeMemory.totalThetaHarvested = Number(
              (parsed.tradeHistory || []).reduce((s: number, t: any) => s + (t.profitDollars || 0), 0).toFixed(2)
            );
            dirty = true;
          }

          if (!parsed.activeMemory) {
            parsed.activeMemory = initDefaultOptionsPortfolio(
              Number.isFinite(parsed.startingBalance) ? parsed.startingBalance : 0
            ).activeMemory;
            dirty = true;
          } else if (!Array.isArray(parsed.activeMemory.episodes)) {
            parsed.activeMemory.episodes = [];
            dirty = true;
          }

          // Deduplicate any persisted colliding IDs across active positions, trade history, legacy, logs, and episodes
          const activeJournalSeen = new Set<string>();
          const dedupPositions = deduplicateEntityIds(parsed.positions, 'opt-pos', activeJournalSeen);
          if (dedupPositions.changed) {
            parsed.positions = dedupPositions.items;
            dirty = true;
          }
          const dedupHistory = deduplicateEntityIds(parsed.tradeHistory, 'rich-opt-live', activeJournalSeen);
          if (dedupHistory.changed) {
            parsed.tradeHistory = dedupHistory.items;
            dirty = true;
          }
          const dedupLegacy = deduplicateEntityIds(parsed.legacyHistory, 'rich-opt-legacy');
          if (dedupLegacy.changed) {
            parsed.legacyHistory = dedupLegacy.items;
            dirty = true;
          }
          const dedupLogs = deduplicateEntityIds(parsed.sessionLogs, 'log-opt');
          if (dedupLogs.changed) {
            parsed.sessionLogs = dedupLogs.items;
            dirty = true;
          }
          const dedupEpisodes = deduplicateEntityIds(parsed.activeMemory.episodes, 'opt-ep');
          if (dedupEpisodes.changed) {
            parsed.activeMemory.episodes = dedupEpisodes.items;
            dirty = true;
          }

          if (dirty) {
            saveOptionsPortfolio(parsed);
          }

          return parsed;
        }
      }
    }
  } catch (err) {
    console.error('Failed to parse options portfolio from localStorage', err);
  }
  return initDefaultOptionsPortfolio(2000);
}

export function saveOptionsPortfolio(account: OptionsPortfolioAccount): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(account));
    }
  } catch (err) {
    console.error('Failed to save options portfolio to localStorage', err);
  }
}

export function resetOptionsPortfolio(capital: number = 2000): OptionsPortfolioAccount {
  const current = loadOptionsPortfolio();
  const realEpisodes = (current.activeMemory?.episodes || []).filter(
    (ep) => !String(ep.id).startsWith('opt-ep-hist-')
  );

  const fresh = initDefaultOptionsPortfolio(capital);
  // A reset clears the journal, not the broker's fee schedule the user set.
  fresh.commissionPerContract = resolveOptionsCommissionPerContract(current.commissionPerContract);
  if (realEpisodes.length > 0) {
    fresh.activeMemory = {
      ...fresh.activeMemory,
      episodes: realEpisodes,
      learningIterations: realEpisodes.length,
      totalThetaHarvested: Number(realEpisodes.reduce((s, e) => s + e.pnl, 0).toFixed(2)),
    };
  }
  saveOptionsPortfolio(fresh);
  return fresh;
}

/**
 * Converts options portfolio records into an audit CSV string matching Rich's format
 */
export function exportOptionsLogsToCSV(account: OptionsPortfolioAccount): string {
  const headers = [
    'Date',
    'Ticker',
    'Session',
    'Bought/Sold',
    'Contract',
    'Expiration',
    '$ Profit (Loss)',
    '% Profit',
    'Open/Closed',
    'Outcome Note',
    'TradingWarz Setup',
    'Golden Zone 61.8% Level',
    'Delta',
    'Theta/Day ($)',
    'Strategy Thesis',
  ];

  const allTrades = [
    ...(account.tradeHistory || []),
    ...(account.legacyHistory || []),
  ];

  const rows = allTrades.map((t) => [
    escapeCsvCell(t.date),
    escapeCsvCell(t.ticker),
    escapeCsvCell(t.session || 'REGULAR'),
    escapeCsvCell(t.boughtSold),
    escapeCsvCell(t.contract),
    escapeCsvCell(t.expiration),
    escapeCsvCell(`$${t.profitDollars.toFixed(2)}`),
    escapeCsvCell(`${t.profitPercent}%`),
    escapeCsvCell(t.status),
    escapeCsvCell(t.outcomeReason),
    escapeCsvCell(t.tradingWarzPattern || 'TradingWarz Confluence'),
    escapeCsvCell(`$${t.goldenZoneSupportLevel}`),
    escapeCsvCell(t.delta),
    escapeCsvCell(`$${t.thetaPerDay.toFixed(2)}`),
    escapeCsvCell(t.whyOpenedThesis),
  ]);

  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

export interface OptionPositionExitDecision {
  shouldExit: boolean;
  reasonCode:
    | 'EXPIRATION'
    | 'PROFIT_TARGET'
    | 'STOP_LOSS'
    | 'STRIKE_DEFENSE_RULE_4'
    | 'LONG_DTE_THETA_GUARD'
    | 'HOLD';
  reason: string;
  strikeDistancePct: number | null;
}

/**
 * Live Alpaca option exit evaluator:
 * 1) Expiration guard (DTE <= 0)
 * 2) Early Profit-Take target (configurable ceiling, capped at 80% for Long options)
 * 3) Hard Stop-Loss (-45% Long debit, -175% Short Put premium)
 * 4) Rule #4 / #5 Strike-Test Defense (Short Put when live spot drops within <= 1.0% of strike)
 * 5) Long Option 2-DTE Theta Cliff Guard (exit losing/flat long options at <= 2 DTE)
 */
export function evaluateOptionPositionExitDecision(
  pos: Pick<
    OptionsPosition,
    'boughtSold' | 'optionType' | 'strike' | 'dteDaysRemaining' | 'unrealizedPnLPercent'
  >,
  profitTakePercent: number,
  liveUnderlyingPrice?: number | null,
): OptionPositionExitDecision {
  const isLong = pos.boughtSold === 'Bought';
  const spot =
    typeof liveUnderlyingPrice === 'number' && Number.isFinite(liveUnderlyingPrice) && liveUnderlyingPrice > 0
      ? liveUnderlyingPrice
      : null;

  let strikeDistancePct: number | null = null;
  if (spot !== null && pos.strike > 0) {
    strikeDistancePct =
      pos.optionType === 'PUT'
        ? Number((((spot - pos.strike) / spot) * 100).toFixed(2))
        : Number((((pos.strike - spot) / spot) * 100).toFixed(2));
  }

  if (pos.dteDaysRemaining <= 0) {
    return {
      shouldExit: true,
      reasonCode: 'EXPIRATION',
      reason: `Expiration Day (0 DTE) close to avoid assignment/exercise risk`,
      strikeDistancePct,
    };
  }

  const effectiveProfitTarget = isLong ? Math.min(80, profitTakePercent) : profitTakePercent;
  if (pos.unrealizedPnLPercent >= effectiveProfitTarget) {
    return {
      shouldExit: true,
      reasonCode: 'PROFIT_TARGET',
      reason: `${pos.unrealizedPnLPercent.toFixed(1)}% profit target reached (≥${effectiveProfitTarget.toFixed(0)}%)`,
      strikeDistancePct,
    };
  }

  if (isLong && pos.unrealizedPnLPercent <= -45) {
    return {
      shouldExit: true,
      reasonCode: 'STOP_LOSS',
      reason: `Long option defensive stop-loss triggered (${pos.unrealizedPnLPercent.toFixed(1)}% ≤ -45%)`,
      strikeDistancePct,
    };
  }

  if (!isLong && pos.unrealizedPnLPercent <= -175) {
    return {
      shouldExit: true,
      reasonCode: 'STOP_LOSS',
      reason: `Short option tail-loss cap triggered (${pos.unrealizedPnLPercent.toFixed(1)}% ≤ -175%)`,
      strikeDistancePct,
    };
  }

  if (!isLong && strikeDistancePct !== null && strikeDistancePct <= 1.0 && pos.unrealizedPnLPercent < 10) {
    return {
      shouldExit: true,
      reasonCode: 'STRIKE_DEFENSE_RULE_4',
      reason: `Rule #4 strike-test defense (${strikeDistancePct.toFixed(2)}% cushion ≤ 1.0%)`,
      strikeDistancePct,
    };
  }

  if (isLong && pos.dteDaysRemaining <= 2 && pos.unrealizedPnLPercent < 25) {
    return {
      shouldExit: true,
      reasonCode: 'LONG_DTE_THETA_GUARD',
      reason: `Long option 2-DTE theta-cliff exit (${pos.dteDaysRemaining} DTE, ${pos.unrealizedPnLPercent.toFixed(1)}% P&L)`,
      strikeDistancePct,
    };
  }

  return {
    shouldExit: false,
    reasonCode: 'HOLD',
    reason: 'Inside active risk corridor',
    strikeDistancePct,
  };
}

/**
 * Computes an NBBO-compliant limit price avoiding blind market-side crossings.
 * Short Put (sell) uses exact NBBO midpoint; Long Option (buy) uses 65% bid->ask price.
 */
export function computeOptionMidpointLimitPrice(
  bidPrice: number,
  askPrice: number,
  side: 'sell' | 'buy',
): number {
  const safeBid = Math.max(0.01, bidPrice);
  const safeAsk = Math.max(safeBid, askPrice);
  const raw = side === 'sell' ? (safeBid + safeAsk) / 2 : safeBid + (safeAsk - safeBid) * 0.65;
  const rounded = Number(raw.toFixed(2));
  return Math.max(safeBid, Math.min(safeAsk, rounded));
}

/**
 * Client-safe closed daily bar sanitizer matching server-side `selectClosedValidDailyCandles`.
 */
export function selectClosedValidDailyCandlesFrontend<
  T extends { timestamp?: number; open?: number; high?: number; low?: number; close?: number; volume?: number },
>(input: T[], nowMs: number = Date.now()): T[] {
  if (!Array.isArray(input)) return [];
  const oneDayMs = 24 * 60 * 60 * 1000;
  const closed = input.filter((candle) => {
    const ts = Number(candle?.timestamp);
    return Number.isFinite(ts) && ts > 0 && ts + oneDayMs <= nowMs;
  });
  let prevTs = -Infinity;
  const valid: T[] = [];
  for (const candle of closed) {
    const ts = Number(candle.timestamp);
    const o = Number(candle.open);
    const h = Number(candle.high);
    const l = Number(candle.low);
    const c = Number(candle.close);
    const v = Number(candle.volume ?? 0);
    if (
      ts <= prevTs ||
      ![o, h, l, c, v].every(Number.isFinite) ||
      o <= 0 ||
      h <= 0 ||
      l <= 0 ||
      c <= 0 ||
      v < 0 ||
      h < Math.max(o, c, l) ||
      l > Math.min(o, c, h)
    ) {
      continue;
    }
    prevTs = ts;
    valid.push(candle);
  }
  return valid;
}

/**
 * Evaluates learned Bayesian K=8 OPTIONS regime multiplier for live market health.
 */
export function evaluateOptionRegimePolicy(
  regimeStats: Record<string, RegimePerformanceStat> | undefined,
  marketHealth?: MarketHealthReport | null,
): { multiplier: number; shouldThrottleWeakSetups: boolean; shouldFavorQuality: boolean; note: string } {
  if (!regimeStats || !marketHealth?.current) {
    return { multiplier: 1, shouldThrottleWeakSetups: false, shouldFavorQuality: false, note: 'Neutral regime prior (1.00x)' };
  }
  const sentimentKey = `OPTIONS|SENT|${marketHealth.current.label}`;
  const vix = marketHealth.current.vix;
  const vixBucket =
    typeof vix !== 'number' || !Number.isFinite(vix) || vix <= 0
      ? 'UNKNOWN'
      : vix < 16
      ? 'LOW_VIX_<16'
      : vix < 22
      ? 'NORMAL_VIX_16_22'
      : vix < 28
      ? 'ELEVATED_VIX_22_28'
      : 'CRISIS_VIX_>28';
  const vixKey = `OPTIONS|VIX|${vixBucket}`;

  const matched = [regimeStats[sentimentKey], regimeStats[vixKey]].filter(
    (row): row is RegimePerformanceStat => Boolean(row && row.tradesCount >= 3),
  );
  if (matched.length === 0) {
    return { multiplier: 1, shouldThrottleWeakSetups: false, shouldFavorQuality: false, note: 'Insufficient regime sample (1.00x)' };
  }
  const avgMultiplier = Number(
    (matched.reduce((sum, r) => sum + r.shrunkMultiplier, 0) / matched.length).toFixed(2),
  );
  return {
    multiplier: avgMultiplier,
    shouldThrottleWeakSetups: avgMultiplier <= 0.78,
    shouldFavorQuality: avgMultiplier >= 1.08,
    note: `Regime scale ${avgMultiplier.toFixed(2)}x (${matched.map((m) => `${m.label}:${m.shrunkMultiplier}x`).join(', ')})`,
  };
}

export interface VerticalSpreadContractQuoteInput {
  symbol: string;
  expiration_date: string;
  type: 'put' | 'call';
  strike_price: number;
  tradable?: boolean;
  quote?: {
    isUsable: boolean;
    bidPrice: number | null;
    askPrice: number | null;
    spreadPercent: number | null;
    delta: number | null;
    impliedVolatility?: number | null;
  } | null;
}

export type VerticalCreditSpreadSelection =
  | {
      selected: true;
      spreadType: 'BULL_PUT_CREDIT_SPREAD' | 'BEAR_CALL_CREDIT_SPREAD';
      shortSymbol: string;
      longSymbol: string;
      shortStrike: number;
      longStrike: number;
      width: number;
      netCreditPerShare: number;
      /** Signed Alpaca multi-leg limit price (negative = minimum net credit received). */
      limitPrice: number;
      maxLossUsd: number;
      maxLossPct: number;
      popPercent: number;
      returnOnRiskPct: number;
      shortDelta: number | null;
      impliedVolatility: number | null;
      expirationDate: string;
    }
  | {
      selected: false;
      reason: string;
    };

/**
 * Selects the optimal defined-risk Bull Put or Bear Call Vertical Credit Spread
 * on high-priced symbols so worst-case max loss (width - netCredit) * 100 stays
 * strictly under the portfolio per-trade equity cap (default 1%).
 */
export function selectVerticalCreditSpreadCandidate(params: {
  strategyType: 'BULL_PUT_SPREAD' | 'BEAR_CALL_SPREAD';
  underlyingPrice: number;
  equity: number;
  contracts: VerticalSpreadContractQuoteInput[];
  targetDelta?: number;
  floorOrCeilingStrike?: number | null;
  maxSingleOptionLossPct?: number;
  minCreditPerShare?: number;
  minCreditToWidthRatio?: number;
  excludedSymbols?: Set<string>;
}): VerticalCreditSpreadSelection {
  const {
    strategyType,
    underlyingPrice,
    equity,
    contracts,
    targetDelta = 0.16,
    floorOrCeilingStrike = null,
    maxSingleOptionLossPct = 1.0,
    minCreditPerShare = 0.15,
    minCreditToWidthRatio = 0.12,
    excludedSymbols,
  } = params;

  if (!Number.isFinite(underlyingPrice) || underlyingPrice <= 0 || !Number.isFinite(equity) || equity <= 0) {
    return { selected: false, reason: 'Invalid underlying price or equity for spread sizing.' };
  }

  const expectedOptionType: 'put' | 'call' = strategyType === 'BULL_PUT_SPREAD' ? 'put' : 'call';
  const eligibleLegs = contracts.filter((c) => {
    const q = c.quote;
    return Boolean(
      c.tradable !== false &&
      c.type === expectedOptionType &&
      (!excludedSymbols || !excludedSymbols.has(String(c.symbol).toUpperCase())) &&
      q?.isUsable &&
      q.bidPrice !== null &&
      q.bidPrice > 0 &&
      q.askPrice !== null &&
      q.askPrice >= q.bidPrice &&
      q.spreadPercent !== null &&
      q.spreadPercent <= 25
    );
  });

  if (eligibleLegs.length < 2) {
    return {
      selected: false,
      reason: `Fewer than 2 tradable ${expectedOptionType.toUpperCase()} legs with fresh OPRA quotes.`,
    };
  }

  const byExpiration = new Map<string, VerticalSpreadContractQuoteInput[]>();
  for (const leg of eligibleLegs) {
    const exp = String(leg.expiration_date || '');
    const list = byExpiration.get(exp) ?? [];
    list.push(leg);
    byExpiration.set(exp, list);
  }

  const maxAllowedLossUsd = (equity * maxSingleOptionLossPct) / 100;
  let best: {
    score: number;
    selection: Extract<VerticalCreditSpreadSelection, { selected: true }>;
  } | null = null;
  let sawSpreadTooWide = false;
  let sawInsufficientCredit = false;

  for (const [exp, legs] of byExpiration.entries()) {
    if (legs.length < 2) continue;

    const shortCandidates = legs.filter((leg) => {
      const strike = leg.strike_price;
      const absDelta = leg.quote?.delta !== null && leg.quote?.delta !== undefined ? Math.abs(leg.quote.delta) : null;
      if (absDelta !== null && (absDelta < 0.06 || absDelta > 0.34)) return false;

      if (strategyType === 'BULL_PUT_SPREAD') {
        if (strike >= underlyingPrice * 0.995) return false;
        if (floorOrCeilingStrike !== null && Number.isFinite(floorOrCeilingStrike) && strike > floorOrCeilingStrike * 1.005) {
          return false;
        }
        return true;
      }

      if (strike <= underlyingPrice * 1.005) return false;
      if (floorOrCeilingStrike !== null && Number.isFinite(floorOrCeilingStrike) && strike < floorOrCeilingStrike * 0.995) {
        return false;
      }
      return true;
    });

    for (const shortLeg of shortCandidates) {
      for (const longLeg of legs) {
        if (shortLeg.symbol === longLeg.symbol) continue;
        const width =
          strategyType === 'BULL_PUT_SPREAD'
            ? Number((shortLeg.strike_price - longLeg.strike_price).toFixed(4))
            : Number((longLeg.strike_price - shortLeg.strike_price).toFixed(4));
        if (width <= 0 || width > 25) continue;

        const shortMid = ((shortLeg.quote!.bidPrice! + shortLeg.quote!.askPrice!) / 2);
        const longMid = ((longLeg.quote!.bidPrice! + longLeg.quote!.askPrice!) / 2);
        const rawNetCredit = Number((shortMid - longMid).toFixed(2));
        if (!Number.isFinite(rawNetCredit) || rawNetCredit < minCreditPerShare || rawNetCredit >= width) {
          if (width * 100 <= maxAllowedLossUsd * 1.5) sawInsufficientCredit = true;
          continue;
        }
        if (rawNetCredit / width < minCreditToWidthRatio) {
          sawInsufficientCredit = true;
          continue;
        }

        const riskCheck = evaluateVerticalCreditSpreadOrderRisk({
          shortSymbol: shortLeg.symbol,
          longSymbol: longLeg.symbol,
          contracts: 1,
          netCreditPerShare: rawNetCredit,
          equity,
          maxSingleOptionLossPct,
        });

        if (!riskCheck.allowed || !riskCheck.spreadType) {
          sawSpreadTooWide = true;
          continue;
        }

        const maxRiskDollars = Math.max(1, riskCheck.maxLossUsd);
        const returnOnRiskPct = Number((((rawNetCredit * 100) / maxRiskDollars) * 100).toFixed(2));
        const absDelta = shortLeg.quote?.delta !== null && shortLeg.quote?.delta !== undefined
          ? Math.abs(shortLeg.quote.delta)
          : targetDelta;
        const popPercent = Number(((1 - Math.min(0.95, Math.max(0.05, absDelta))) * 100).toFixed(1));
        const deltaPenalty = Math.abs(absDelta - targetDelta) * 120;
        const spreadFriction = ((shortLeg.quote!.spreadPercent || 0) + (longLeg.quote!.spreadPercent || 0)) * 0.25;
        const score = returnOnRiskPct + (popPercent - 75) * 0.6 - deltaPenalty - spreadFriction;

        if (!best || score > best.score) {
          best = {
            score,
            selection: {
              selected: true,
              spreadType: riskCheck.spreadType,
              shortSymbol: shortLeg.symbol.toUpperCase(),
              longSymbol: longLeg.symbol.toUpperCase(),
              shortStrike: shortLeg.strike_price,
              longStrike: longLeg.strike_price,
              width: riskCheck.width,
              netCreditPerShare: rawNetCredit,
              limitPrice: Number((-rawNetCredit).toFixed(2)),
              maxLossUsd: riskCheck.maxLossUsd,
              maxLossPct: riskCheck.maxLossPct,
              popPercent,
              returnOnRiskPct,
              shortDelta: shortLeg.quote?.delta ?? null,
              impliedVolatility: shortLeg.quote?.impliedVolatility ?? null,
              expirationDate: exp,
            },
          };
        }
      }
    }
  }

  if (best) return best.selection;
  if (sawSpreadTooWide) {
    return {
      selected: false,
      reason: `All available ${strategyType === 'BULL_PUT_SPREAD' ? 'Bull Put' : 'Bear Call'} spreads exceeded the ${maxSingleOptionLossPct}% equity cap ($${maxAllowedLossUsd.toFixed(0)} max loss).`,
    };
  }
  if (sawInsufficientCredit) {
    return {
      selected: false,
      reason: `Available narrow spreads paid < $${minCreditPerShare.toFixed(2)} or < ${Math.round(minCreditToWidthRatio * 100)}% credit-to-width.`,
    };
  }
  return {
    selected: false,
    reason: `No OTM ${strategyType === 'BULL_PUT_SPREAD' ? 'Bull Put' : 'Bear Call'} spread pair found under anchor floor/ceiling.`,
  };
}

