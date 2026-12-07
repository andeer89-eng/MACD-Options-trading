/**
 * 360° Multi-Indicator Confluence Matrix & Setup Confidence Scoring Engine
 *
 * Computes a unified Setup Confidence Score (0-100%) and Grade (A+, A, B, C, D/F)
 * from real fetched OHLCV candles, real divergence detection, live CBOE option chain data,
 * and live sector relative alpha. Never fabricates candles, charCode hashes, or fake ATR.
 */

import {
  calculateIndicators,
  Candle,
  detectDivergences,
  filterActiveDivergences,
  getLatestVolatilityMetrics,
} from './trullasStrategy';
import { calculateNadarayaWatsonEnvelope, calculateSmartMoneyConcepts } from './luxalgoIndicators';
import { calculateRollingPriceMacdCorrelation, computeEmpiricalHistoricalAccuracy } from './signalWeightingEngine';
import { calculateStageAnalysis } from './trendSpiderEngine';
import { TickerOptionsSummary } from './cboeOptionsEngine';
import {
  evaluateSymbolMl4t1DProfile,
  SymbolMl4t1DProfile,
} from './ml4tFactorsEngine';
import { SP500_UNIVERSE } from '../data/sp500Universe';
import { lookupGlobalCompany } from '../data/globalTickers';
import { getSettledDailyCandles } from './closedBarGuard';

function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerpNum(a: number, b: number, t: number): number {
  const ct = clampNum(t, 0, 1);
  return a + (b - a) * ct;
}

export interface AngleEvaluation {
  id: string;
  name: string;
  weightPct: number;
  score: number;
  verdict: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  headline: string;
  evidencePoints: string[];
  metrics: { [key: string]: string | number };
}

export interface ConfluenceContext {
  sectorAlphaPct?: number | null;
  relPerfVsSpyPct?: number | null;
  relVolStDev?: number | null;
  matchingSetup?: { type: string; qualityScore: number; timeframe?: string } | null;
  tosSignals?: Array<{ id: string; label: string; direction: 'BULLISH' | 'BEARISH'; strength: number }>;
  cboeSummary?: TickerOptionsSummary | null;
  recordedStats?: { wins: number; total: number };
  isStagnant?: boolean;
  opposingSetupCount?: number;
  opposingTosCount?: number;
}

export const HIGH_CONVICTION_MIN_SCORE = 68; // Grade B or higher (excludes Grade C <68 & Grade D <55)

export type UnifiedConvictionGrade = 'A+' | 'A' | 'B' | 'C' | 'D';

export function scoreToUnifiedConvictionGrade(score: number): {
  grade: UnifiedConvictionGrade;
  tier: 'ELITE' | 'HIGH CONVICTION' | 'STRONG' | 'SPECULATIVE' | 'WEAK';
  confluenceTier: 'ELITE CONFLUENCE' | 'HIGH CONVICTION' | 'QUALIFIED SETUP' | 'SPECULATIVE' | 'REJECT';
} {
  if (score >= 88) return { grade: 'A+', tier: 'ELITE', confluenceTier: 'ELITE CONFLUENCE' };
  if (score >= 78) return { grade: 'A', tier: 'HIGH CONVICTION', confluenceTier: 'HIGH CONVICTION' };
  if (score >= 68) return { grade: 'B', tier: 'STRONG', confluenceTier: 'QUALIFIED SETUP' };
  if (score >= 55) return { grade: 'C', tier: 'SPECULATIVE', confluenceTier: 'SPECULATIVE' };
  return { grade: 'D', tier: 'WEAK', confluenceTier: 'REJECT' };
}

export interface Candidate360Confluence {
  symbol: string;
  companyName: string;
  sector: string;
  subIndustry?: string;
  exchange?: string;
  currency?: string;
  price: number;
  direction: 'BULLISH' | 'BEARISH';
  overallScore: number;
  overallGrade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F';
  confidenceTier: 'ELITE CONFLUENCE' | 'HIGH CONVICTION' | 'QUALIFIED SETUP' | 'SPECULATIVE' | 'REJECT';
  angles: {
    trullasMacd: AngleEvaluation;
    luxalgoSmc: AngleEvaluation;
    indicatorLibrary: AngleEvaluation;
    cboeOptions: AngleEvaluation;
    signalWeighting: AngleEvaluation;
    sectorMacro: AngleEvaluation;
  };
  confirmedEvidenceBadges: string[];
  ml4tProfile?: SymbolMl4t1DProfile | null;
  executionPlan: {
    recommendedAction: 'FULL_TRANCHE_BUY' | 'STARTER_BUY' | 'CAUTION_WAIT' | 'AVOID';
    entryTrigger: number;
    stopLoss: number;
    target1: number;
    target2: number;
    riskRewardRatio: number;
    suggestedAllocationPct: number;
    reasons: string[];
  };
}

function evaluateTrullasPillarsAngle(
  symbol: string,
  candles: Candle[],
  direction: 'BULLISH' | 'BEARISH',
  context?: ConfluenceContext
): AngleEvaluation {
  const isBull = direction === 'BULLISH';
  const indicatorPoints = calculateIndicators(candles);
  const lastPoint = indicatorPoints[indicatorPoints.length - 1];
  const prevPoint = indicatorPoints[indicatorPoints.length - 2];
  const rsiVal = lastPoint?.rsi ?? 50;
  const macdLine = lastPoint?.macd ?? 0;
  const signalLine = lastPoint?.signal ?? 0;
  const hist = lastPoint?.histogram ?? 0;
  const prevHist = prevPoint?.histogram ?? 0;
  const volMetrics = getLatestVolatilityMetrics(candles, 14);
  const atrVal = volMetrics.atr > 0 ? volMetrics.atr : candles[candles.length - 1].close * 0.015;

  const detectedSetups = filterActiveDivergences(
    detectDivergences(symbol, '1d', indicatorPoints),
    candles
  );
  const matchingSetups = detectedSetups.filter((s) =>
    isBull ? s.type.startsWith('BULLISH') : s.type.startsWith('BEARISH')
  );
  const latestSetup = matchingSetups[0];
  const extSetupType = context?.matchingSetup?.type?.toUpperCase() || '';
  const matchingTos = Array.isArray(context?.tosSignals)
    ? [...context.tosSignals]
        .filter((s) => s.direction === direction)
        .sort((a, b) => (b.strength || 0) - (a.strength || 0))
    : [];

  const hasTriple =
    matchingSetups.some((s) => s.type.includes('TRIPLE')) || extSetupType.includes('TRIPLE');
  const hasDouble =
    matchingSetups.some((s) => s.type.includes('DOUBLE')) || extSetupType.includes('DOUBLE');

  let score = 36;
  const evidence: string[] = [];

  // Smooth continuous RSI curve (no binary cliff & decoupled from matchingTos count)
  const dirRsi = isBull ? rsiVal : 100 - rsiVal;
  let rsiPts = 10;
  if (dirRsi <= 34) {
    rsiPts = 18;
    evidence.push(`RSI Oversold/Overbought Exhaustion at ${rsiVal.toFixed(1)}`);
  } else if (dirRsi <= 46) {
    rsiPts = Math.round(lerpNum(18, 15, (dirRsi - 34) / 12));
    evidence.push(`RSI Reversal Momentum zone at ${rsiVal.toFixed(1)} (${direction})`);
  } else if (dirRsi <= 66) {
    rsiPts = 16;
    evidence.push(`RSI Trend Momentum zone at ${rsiVal.toFixed(1)} supporting ${direction} follow-through`);
  } else if (dirRsi <= 82) {
    rsiPts = Math.round(lerpNum(16, 8, (dirRsi - 66) / 16));
    evidence.push(`RSI elevated at ${rsiVal.toFixed(1)}`);
  } else {
    rsiPts = Math.round(Math.max(6, 8 - (dirRsi - 82) * 0.12));
    evidence.push(`RSI stretched at ${rsiVal.toFixed(1)}`);
  }
  score += rsiPts;

  // Smooth ATR-normalized MACD regime + histogram slope (eliminates 12-pt binary hist > prevHist cliff)
  const atrScale = Math.max(0.001, atrVal * 0.35);
  const dirSpread = (isBull ? macdLine - signalLine : signalLine - macdLine) / atrScale;
  const dirSlope = (isBull ? hist - prevHist : prevHist - hist) / (atrScale * 0.35);
  const dirMacdSign = (isBull ? macdLine : -macdLine) > 0 ? 1.5 : 0;
  const regimePts = 5.5 + 4.5 * Math.tanh(dirSpread * 1.1) + dirMacdSign;
  const slopePts = 4.5 + 3.5 * Math.tanh(dirSlope * 0.9);
  const macdPts = Math.round(clampNum(regimePts + slopePts, 1, 18));
  score += macdPts;
  if ((isBull && hist > prevHist) || (!isBull && hist < prevHist)) {
    evidence.push(`MACD Histogram accelerating ${direction.toLowerCase()} (Δ ${(hist - prevHist) >= 0 ? '+' : ''}${(hist - prevHist).toFixed(3)})`);
  } else if ((isBull && macdLine > signalLine) || (!isBull && macdLine < signalLine)) {
    evidence.push(`MACD Line aligned with ${direction} regime (Spread ${(macdLine - signalLine).toFixed(3)})`);
  } else {
    evidence.push(`MACD Histogram Δ ${(hist - prevHist).toFixed(3)}`);
  }

  let divLabel = 'No Active Divergence';
  const qualityDisplay = latestSetup?.qualityScore ?? context?.matchingSetup?.qualityScore ?? 75;
  const qBonus = (clampNum(qualityDisplay, 50, 95) - 50) / 45;
  if (hasTriple) {
    const tosBonus = matchingTos.length >= 2 ? 3 : matchingTos.length === 1 ? 1.5 : 0;
    score += Math.round(27 + qBonus * 3 + tosBonus);
    divLabel = 'Triple Divergence';
    evidence.push(`Confirmed Triple MACD Divergence (${qualityDisplay}% quality) in OHLCV structure`);
  } else if (hasDouble) {
    const tosBonus = matchingTos.length >= 2 ? 3 : matchingTos.length === 1 ? 1.5 : 0;
    score += Math.round(20 + qBonus * 3 + tosBonus);
    divLabel = 'Double Divergence';
    evidence.push(`Confirmed Double MACD Divergence (${qualityDisplay}% quality) in OHLCV structure`);
  } else if (matchingSetups.length > 0) {
    score += Math.round(13 + qBonus * 3 + (matchingTos.length >= 2 ? 2 : 0));
    divLabel = 'Single Divergence';
    evidence.push(`Confirmed single MACD divergence in current window`);
  } else if (matchingTos.length > 0) {
    const t1 = (matchingTos[0]?.strength ?? 70) / 100;
    const t2 = (matchingTos[1]?.strength ?? 0) / 100;
    const t3 = (matchingTos[2]?.strength ?? 0) / 100;
    const tosScore = Math.min(18, Math.round(t1 * 10 + t2 * 6 + t3 * 3.5));
    score += tosScore;
    divLabel = matchingTos.length >= 2 ? `TOS Multi-Signal (${matchingTos.length})` : 'TOS Momentum Signal';
    evidence.push(`${matchingTos.length} ThinkScript momentum/breakout trigger(s) aligned ${direction}`);
  } else {
    evidence.push(`No qualifying ${direction.toLowerCase()} MACD divergence in current bar window`);
  }

  score = Math.min(100, Math.max(20, score));

  return {
    id: 'trullas-macd',
    name: 'Trullàs 4-Pillars Momentum',
    weightPct: 25,
    score,
    verdict: score >= 70 ? direction : 'NEUTRAL',
    headline:
      latestSetup || context?.matchingSetup
        ? `${divLabel} (${qualityDisplay}% quality) · RSI ${rsiVal.toFixed(1)}`
        : `${divLabel} · RSI ${rsiVal.toFixed(1)}`,
    evidencePoints: evidence,
    metrics: {
      'RSI (14)': rsiVal.toFixed(1),
      'MACD Histogram': hist.toFixed(3),
      'Divergence Type': divLabel,
      'Signal Spread': (macdLine - signalLine).toFixed(3),
    },
  };
}

function evaluateLuxAlgoAngle(
  candles: Candle[],
  direction: 'BULLISH' | 'BEARISH'
): AngleEvaluation {
  const isBull = direction === 'BULLISH';
  const nwe = calculateNadarayaWatsonEnvelope(candles, 8.0, 2.5);
  const smc = calculateSmartMoneyConcepts(candles);
  const volMetrics = getLatestVolatilityMetrics(candles, 14);

  let score = 38;
  const evidence: string[] = [];

  const currentPrice = candles[candles.length - 1].close;
  const atrVal = volMetrics.atr > 0 ? volMetrics.atr : currentPrice * 0.015;
  const lastLower = nwe.lower[nwe.lower.length - 1] ?? currentPrice;
  const lastUpper = nwe.upper[nwe.upper.length - 1] ?? currentPrice;
  const width = Math.max(0.001, lastUpper - lastLower);
  const rawPos = (currentPrice - lastLower) / width; // 0 = lower band, 1 = upper band
  const dirPos = clampNum(isBull ? rawPos : 1 - rawPos, -0.25, 1.25);

  // Smooth NWE kernel slope alignment (0..10 pts)
  const yhatLen = nwe.yhat.length;
  const yhatNow = nwe.yhat[yhatLen - 1] ?? currentPrice;
  const yhatPrev = nwe.yhat[Math.max(0, yhatLen - 6)] ?? yhatNow;
  const dirKernelSlope = (isBull ? yhatNow - yhatPrev : yhatPrev - yhatNow) / Math.max(0.001, atrVal);
  const kernelSlopePts = Math.round(5 + 5 * Math.tanh(dirKernelSlope * 0.9));
  score += kernelSlopePts;

  // Smooth piecewise NWE channel score (0..26 pts): zero binary jump at midline
  let nwePts = 18;
  if (dirPos <= 0.15) {
    nwePts = Math.round(lerpNum(26, 23, clampNum((dirPos + 0.1) / 0.25, 0, 1)));
    evidence.push(
      `Price touching LuxAlgo NWE ${isBull ? 'lower' : 'upper'} envelope band ($${(isBull ? lastLower : lastUpper).toFixed(2)})`
    );
  } else if (dirPos <= 0.45) {
    nwePts = Math.round(lerpNum(23, 17, (dirPos - 0.15) / 0.3));
    evidence.push(`Price operating in favorable NWE mean-reversion half`);
  } else if (dirPos <= 0.85) {
    nwePts = Math.round(lerpNum(17, 22, (dirPos - 0.45) / 0.4));
    evidence.push(`Price riding ${direction.toLowerCase()} trend channel inside NWE bands`);
  } else {
    nwePts = Math.round(lerpNum(22, 12, clampNum((dirPos - 0.85) / 0.35, 0, 1)));
    evidence.push(`Price extended near outer NWE boundary`);
  }
  score += nwePts;

  // Proximity-weighted SMC Order Blocks + FVGs + Structure Shifts (0..26 pts)
  const dirOBs = smc.activeOrderBlocks.filter((ob) =>
    ob.type === (isBull ? 'BULLISH_OB' : 'BEARISH_OB')
  );
  const dirFVGs = smc.activeFVGs.filter((f) =>
    f.type === (isBull ? 'BULLISH_FVG' : 'BEARISH_FVG')
  );

  const proximityWeight = (midPrice: number): number => {
    if (currentPrice <= 0) return 0.2;
    const distPct = (Math.abs(currentPrice - midPrice) / currentPrice) * 100;
    return clampNum(1 - distPct / 12, 0.2, 1.0);
  };

  const bestObProx = dirOBs.reduce((best, ob) => {
    const mid = (ob.topPrice + ob.bottomPrice) / 2;
    return Math.max(best, proximityWeight(mid));
  }, 0);
  const bestFvgProx = dirFVGs.reduce((best, f) => {
    return Math.max(best, proximityWeight(f.midPrice));
  }, 0);

  const obPts = dirOBs.length > 0 ? 5 + bestObProx * 7 : 2;
  const fvgPts = dirFVGs.length > 0 ? 3 + bestFvgProx * 4 : 1;

  const recentShifts = smc.structureShifts.slice(-4);
  const latestShift = recentShifts[recentShifts.length - 1];
  const latestAligned = latestShift
    ? isBull
      ? latestShift.type.endsWith('_BULL')
      : latestShift.type.endsWith('_BEAR')
    : false;
  const anyAlignedShift = recentShifts.some((s) =>
    isBull ? s.type.endsWith('_BULL') : s.type.endsWith('_BEAR')
  );
  const structPts = latestAligned ? 5 : anyAlignedShift ? 3 : 0;

  const zone = smc.premiumDiscountZone.currentZone;
  const zonePts =
    (isBull && zone === 'DISCOUNT') || (!isBull && zone === 'PREMIUM')
      ? 4
      : zone === 'EQUILIBRIUM'
      ? 2
      : 1;

  const smcPts = Math.round(clampNum(obPts + fvgPts + structPts + zonePts, 3, 28));
  score += smcPts;

  if (dirOBs.length > 0) {
    evidence.push(
      `Institutional ${isBull ? 'Demand' : 'Supply'} Order Block${dirFVGs.length > 0 ? ' + FVG' : ''} [SMC] (${Math.round(bestObProx * 100)}% proximity)`
    );
  } else if (dirFVGs.length > 0) {
    evidence.push(`Unmitigated ${isBull ? 'Bullish' : 'Bearish'} Fair Value Gap [SMC] supporting structure`);
  } else {
    evidence.push(`${smc.orderBlocks.length} Order Blocks / ${smc.fairValueGaps.length} FVGs tracked`);
  }

  score = Math.min(100, Math.max(25, score));

  return {
    id: 'luxalgo-smc',
    name: 'LuxAlgo SMC & Kernel Envelopes',
    weightPct: 20,
    score,
    verdict: score >= 70 ? direction : 'NEUTRAL',
    headline: `Nadaraya-Watson ($${lastLower.toFixed(2)}–$${lastUpper.toFixed(2)}) & ${smc.orderBlocks.length} SMC Blocks`,
    evidencePoints: evidence,
    metrics: {
      'NWE Lower Band': `$${lastLower.toFixed(2)}`,
      'NWE Upper Band': `$${lastUpper.toFixed(2)}`,
      'Order Blocks Detected': smc.orderBlocks.length,
      'Fair Value Gaps': smc.fairValueGaps.length,
    },
  };
}

function evaluateIndicatorLibraryAngle(
  candles: Candle[],
  direction: 'BULLISH' | 'BEARISH',
  tosSignals?: Array<{ id: string; label: string; direction: 'BULLISH' | 'BEARISH'; strength: number }>,
  relVolStDev?: number | null
): AngleEvaluation {
  const isBull = direction === 'BULLISH';
  const len = candles.length;
  const currentPrice = candles[len - 1].close;
  const volMetrics = getLatestVolatilityMetrics(candles, 14);
  const atr20 = volMetrics.atr > 0 ? volMetrics.atr : currentPrice * 0.015;

  let cumVol = 0;
  let cumVolPrice = 0;
  for (let i = Math.max(0, len - 20); i < len; i++) {
    const c = candles[i];
    const typical = (c.high + c.low + c.close) / 3;
    cumVolPrice += typical * c.volume;
    cumVol += c.volume;
  }
  const vwap = cumVol > 0 ? cumVolPrice / cumVol : currentPrice;

  const windowSize = Math.min(20, len);
  const closes = candles.slice(-windowSize).map((c) => c.close);
  const sma = closes.reduce((a, b) => a + b, 0) / windowSize;
  const variance = closes.reduce((a, b) => a + Math.pow(b - sma, 2), 0) / windowSize;
  const stdDev = Math.sqrt(variance);
  const bbUpper = sma + 2 * stdDev;
  const bbLower = sma - 2 * stdDev;
  const bbPercentB = bbUpper - bbLower > 0 ? (currentPrice - bbLower) / (bbUpper - bbLower) : 0.5;

  let score = 31;
  const evidence: string[] = [];

  // Smooth ATR-normalized VWAP curve (0..18 pts)
  const vwapDistAtr = (currentPrice - vwap) / Math.max(0.001, atr20);
  const dirVwap = isBull ? vwapDistAtr : -vwapDistAtr;
  const vwapPts = Math.round(clampNum(9 + 9 * Math.tanh(dirVwap * 0.75), 0, 18));
  score += vwapPts;
  if (dirVwap >= -0.25) {
    evidence.push(
      `VWAP ${isBull ? 'Support' : 'Resistance'}: Price aligned with 20d VWAP benchmark ($${vwap.toFixed(2)})`
    );
  }

  // Smooth Bollinger %B curve (0..14 pts), decoupled from matchingTos cliff
  const dirBb = isBull ? bbPercentB : 1 - bbPercentB;
  let bbPts = 8;
  if (dirBb <= 0.22) {
    bbPts = 14;
    evidence.push(`Bollinger Band %B at ${(bbPercentB * 100).toFixed(1)}% (band compression zone)`);
  } else if (dirBb <= 0.45) {
    bbPts = Math.round(lerpNum(14, 9, (dirBb - 0.22) / 0.23));
    evidence.push(`Bollinger Band %B balanced at ${(bbPercentB * 100).toFixed(1)}%`);
  } else if (dirBb <= 0.85) {
    bbPts = Math.round(lerpNum(9, 13, (dirBb - 0.45) / 0.4));
    evidence.push(`Bollinger Band %B at ${(bbPercentB * 100).toFixed(1)}% confirming directional expansion`);
  } else {
    bbPts = Math.round(lerpNum(13, 6, clampNum((dirBb - 0.85) / 0.25, 0, 1)));
    evidence.push(`Bollinger Band %B extended at ${(bbPercentB * 100).toFixed(1)}%`);
  }
  score += bbPts;

  const candleData = candles.map((c) => ({
    time: c.dateStr || c.timestamp,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
  }));
  const stage = calculateStageAnalysis(candleData);

  // Smooth Weinstein Stage curve (-16..+16 pts) without 15-pt cliff at maSlope = 0.40%
  const dirDist = isBull ? stage.distanceFromMaPercent : -stage.distanceFromMaPercent;
  const dirSlope = isBull ? stage.maSlope : -stage.maSlope;
  const stagePts = Math.round(clampNum(dirDist * 1.1 + dirSlope * 5.0, -16, 16));
  score += stagePts;

  if (stage.currentStage === 'STAGE_4_DECLINING') {
    evidence.push(
      isBull
        ? `Stage 4 Markdown (${stage.distanceFromMaPercent}% below declining MA $${stage.ma30Week.toFixed(2)}). Counter-trend risk.`
        : `Stage 4 Markdown validates bearish trend.`
    );
  } else if (stage.currentStage === 'STAGE_2_ADVANCING') {
    evidence.push(
      isBull
        ? `Stage 2 Markup (+${stage.distanceFromMaPercent}% above rising MA $${stage.ma30Week.toFixed(2)}).`
        : `Stage 2 Bull Trend resists short thesis.`
    );
  }

  // Strength-weighted diminishing TOS scan score (0..18 pts)
  const matchingTos = Array.isArray(tosSignals)
    ? [...tosSignals]
        .filter((s) => s.direction === direction)
        .sort((a, b) => (b.strength || 0) - (a.strength || 0))
    : [];
  if (matchingTos.length > 0) {
    const s0 = matchingTos[0]?.strength ?? 0;
    const s1 = matchingTos[1]?.strength ?? 0;
    const s2 = matchingTos[2]?.strength ?? 0;
    const tosPts = Math.min(18, Math.round(s0 * 0.095 + s1 * 0.065 + s2 * 0.045));
    score += tosPts;
    evidence.push(
      `TOS Multi-Scan (${matchingTos.length}): ${matchingTos.slice(0, 3).map((s) => s.label).join(', ')}`
    );
  }

  // Smooth Relative Volume Surge curve (0..8 pts)
  if (typeof relVolStDev === 'number' && Number.isFinite(relVolStDev) && relVolStDev > 0.6) {
    const volPts = Math.round(clampNum(((relVolStDev - 0.6) / 2.4) * 8, 0, 8));
    score += volPts;
    if (relVolStDev >= 1.4) {
      evidence.push(`Institutional Volume Surge +${relVolStDev.toFixed(1)}σ`);
    }
  }

  score = Math.min(100, Math.max(20, score));

  return {
    id: 'indicator-library',
    name: 'Indicator Library Consensus',
    weightPct: 20,
    score,
    verdict: score >= 70 ? direction : 'NEUTRAL',
    headline: `VWAP ($${vwap.toFixed(2)}) + ${stage.stageName}`,
    evidencePoints: evidence,
    metrics: {
      'Institutional VWAP': `$${vwap.toFixed(2)}`,
      'Bollinger %B': `${(bbPercentB * 100).toFixed(1)}%`,
      'Weinstein Stage': stage.stageName,
      '30-Period SMA': `$${stage.ma30Week.toFixed(2)}`,
    },
  };
}

function evaluateCboeAngle(
  cboeSummary: TickerOptionsSummary | null | undefined,
  direction: 'BULLISH' | 'BEARISH'
): AngleEvaluation {
  if (!cboeSummary || !cboeSummary.chainAvailable) {
    return {
      id: 'cboe-options',
      name: 'CBOE Options Flow & GEX',
      weightPct: 15,
      score: 50,
      verdict: 'NEUTRAL',
      headline: 'Live CBOE option chain unavailable for symbol (Neutral weight)',
      evidencePoints: [
        cboeSummary?.unavailableReason || 'Option chain not loaded or non-optionable instrument; neutral 50/100 weight applied.',
      ],
      metrics: {
        'CBOE Chain': 'Unavailable',
        '30d Realized HV': cboeSummary?.historicalVol30dPct !== null && cboeSummary?.historicalVol30dPct !== undefined
          ? `${cboeSummary.historicalVol30dPct}%`
          : 'N/A',
      },
    };
  }

  const isBull = direction === 'BULLISH';
  let score = 60;
  const evidence: string[] = [];

  const gex = cboeSummary.totalGexMillions ?? 0;
  const gexRegime = gex >= 0 ? `Long Gamma (+$${gex.toFixed(1)}M)` : `Short Gamma (-$${Math.abs(gex).toFixed(1)}M)`;
  if (gex >= 0) {
    score += 12;
    evidence.push(`GEX Regime: ${gexRegime} (stabilizing dealer gamma)`);
  } else {
    evidence.push(`GEX Regime: ${gexRegime} (elevated dealer hedging volatility)`);
  }

  const pc = cboeSummary.putCallRatio;
  if (pc !== null) {
    if ((isBull && pc < 0.85) || (!isBull && pc > 1.1)) {
      score += 15;
      evidence.push(`Put/Call Volume Ratio ${pc.toFixed(2)} aligns with ${direction} bias`);
    } else {
      score += 5;
      evidence.push(`Put/Call Volume Ratio at ${pc.toFixed(2)}`);
    }
  }

  if (cboeSummary.maxPainStrike !== null) {
    evidence.push(`Max Pain Strike (${cboeSummary.selectedExpiration || 'near exp'}): $${cboeSummary.maxPainStrike.toFixed(2)}`);
  }
  if (cboeSummary.impliedVolatilityPct !== null) {
    evidence.push(`ATM Implied Volatility: ${cboeSummary.impliedVolatilityPct}%`);
  }

  score = Math.min(100, Math.max(35, score));

  return {
    id: 'cboe-options',
    name: 'CBOE Options Flow & GEX',
    weightPct: 15,
    score,
    verdict: score >= 75 ? direction : 'NEUTRAL',
    headline: `${gexRegime}${pc !== null ? ` · P/C ${pc.toFixed(2)}` : ''}`,
    evidencePoints: evidence,
    metrics: {
      'CBOE Score': `${score}%`,
      'GEX Regime': gexRegime,
      'Put/Call Ratio': pc !== null ? pc.toFixed(2) : 'N/A',
      'Max Pain Strike': cboeSummary.maxPainStrike !== null ? `$${cboeSummary.maxPainStrike.toFixed(2)}` : 'N/A',
      'ATM Gamma (Γ)': cboeSummary.averageGreeks.gammaAtm !== null ? cboeSummary.averageGreeks.gammaAtm.toFixed(4) : 'N/A',
    },
  };
}

function evaluateSignalWeightingAngle(
  symbol: string,
  candles: Candle[],
  recordedStats?: { wins: number; total: number },
  tosSignals?: Array<{ id: string; label: string; direction: 'BULLISH' | 'BEARISH'; strength: number }>,
  direction: 'BULLISH' | 'BEARISH' = 'BULLISH',
  ml4tProfile?: SymbolMl4t1DProfile | null
): AngleEvaluation {
  const rollingCorrelation = calculateRollingPriceMacdCorrelation(candles, 30);
  const { winRate, totalSignals, hasHistory } = computeEmpiricalHistoricalAccuracy(
    candles,
    symbol,
    '1d',
    recordedStats
  );

  const matchingTos = Array.isArray(tosSignals)
    ? [...tosSignals]
        .filter((s) => s.direction === direction)
        .sort((a, b) => (b.strength || 0) - (a.strength || 0))
    : [];

  // Smooth correlation contribution (0..38 pts, saturates cleanly at r=0.70)
  const corrPts = Math.min(38, Math.round(Math.min(1, Math.abs(rollingCorrelation) / 0.7) * 38));

  // Bayesian shrinkage toward 50% prior when sample size < 10 prevents n=1 100% overfitting
  const shrinkage = Math.min(1, totalSignals / 10);
  const shrunkWinRate = hasHistory ? 50 * (1 - shrinkage) + winRate * shrinkage : null;
  const tosPriorBoost = matchingTos.length > 0
    ? Math.min(10, Math.round((matchingTos[0].strength / 100) * 6 + ((matchingTos[1]?.strength ?? 0) / 100) * 4))
    : 0;
  const winPts =
    shrunkWinRate !== null
      ? Math.min(56, Math.round((shrunkWinRate / 100) * 56))
      : 29 + tosPriorBoost;

  const ml4tContribution = ml4tProfile ? Math.round((ml4tProfile.ml4tScore - 50) * 0.25) : 0;
  const score = Math.min(98, Math.max(25, corrPts + winPts + ml4tContribution));

  const evidence: string[] = [
    `30d Price-MACD Histogram Pearson correlation: r = ${rollingCorrelation.toFixed(2)}`,
    hasHistory
      ? `Empirical setup accuracy on ${symbol}: ${winRate.toFixed(1)}% across ${totalSignals} resolved setups (Bayesian shrunk ${shrunkWinRate?.toFixed(1)}%)`
      : matchingTos.length > 0
      ? `Multi-indicator consensus prior (${matchingTos.length} aligned TOS scans) applied alongside correlation`
      : `No prior resolved setups in this candle window for ${symbol} (neutral prior weight applied)`,
  ];

  if (ml4tProfile) {
    evidence.push(
      `ML4T 1D Causal (.shift(1)): ${ml4tProfile.ml4tScore}% · ${ml4tProfile.headline}`
    );
  }

  return {
    id: 'signal-weighting',
    name: 'Signal Weighting & Accuracy',
    weightPct: 10,
    score,
    verdict: score >= 75 ? direction : 'NEUTRAL',
    headline: hasHistory
      ? `Empirical Win Rate ${winRate.toFixed(1)}% (n=${totalSignals}) & r=${rollingCorrelation.toFixed(2)}`
      : `Price-MACD Correlation r=${rollingCorrelation.toFixed(2)}${matchingTos.length > 0 ? ` · ${matchingTos.length} TOS Scans` : ''}`,
    evidencePoints: evidence,
    metrics: {
      'Confidence Score': `${score}%`,
      'Rolling Correlation (r)': rollingCorrelation.toFixed(2),
      'Empirical Win Rate': hasHistory ? `${winRate.toFixed(1)}%` : 'N/A',
      'Resolved Setups': totalSignals,
      ...(ml4tProfile
        ? { 'ML4T 1D Quant': `${ml4tProfile.ml4tScore}% (${ml4tProfile.alignedCount}/${ml4tProfile.totalEvaluated})` }
        : {}),
    },
  };
}

function evaluateSectorMacroAngle(
  sector: string,
  candles: Candle[],
  sectorAlphaPct?: number | null,
  relPerfVsSpyPct?: number | null,
  direction: 'BULLISH' | 'BEARISH' = 'BULLISH'
): AngleEvaluation {
  const isBull = direction === 'BULLISH';
  const vol = getLatestVolatilityMetrics(candles, 14);
  const atr = vol.atr;
  const atrPct = vol.atrPercent;

  let score = 36;
  const evidence: string[] = [];

  // Smooth ATR volatility ramp (2..18 pts): eliminates 12-pt cliff at 1.20%
  const atrPts = Math.round(clampNum(((atrPct - 0.4) / 1.8) * 14 + 4, 2, 18));
  score += atrPts;
  if (atrPct >= 1.0) {
    evidence.push(`ATR Volatility ${atrPct.toFixed(2)}% exceeds 1.0% momentum hurdle`);
  } else {
    evidence.push(`ATR Volatility at ${atrPct.toFixed(2)}% (compressed range)`);
  }

  let alphaLabel = 'N/A';
  if (typeof relPerfVsSpyPct === 'number' && Number.isFinite(relPerfVsSpyPct)) {
    const dirAlpha = isBull ? relPerfVsSpyPct : -relPerfVsSpyPct;
    alphaLabel = `${relPerfVsSpyPct >= 0 ? '+' : ''}${relPerfVsSpyPct.toFixed(1)}% vs SPY`;
    // Smooth piecewise alpha curve (2..42 pts)
    const alphaPts =
      dirAlpha <= 0
        ? Math.round(clampNum(14 + dirAlpha * 1.2, 2, 14))
        : Math.round(clampNum(14 + Math.min(dirAlpha, 12) * 1.3 + Math.max(0, dirAlpha - 12) * 0.5, 14, 42));
    score += alphaPts;
    if (dirAlpha >= 15) {
      evidence.push(`30-Bar Ticker Alpha (${alphaLabel}) shows elite ${direction} market leadership`);
    } else if (dirAlpha >= 5) {
      evidence.push(`30-Bar Ticker Alpha (${alphaLabel}) strongly confirms ${direction} leadership`);
    } else if (dirAlpha > 0) {
      evidence.push(`30-Bar Ticker Alpha (${alphaLabel}) aligns with ${direction} bias`);
    } else {
      evidence.push(`30-Bar Ticker Alpha (${alphaLabel}) trailing benchmark`);
    }
  } else if (typeof sectorAlphaPct === 'number' && Number.isFinite(sectorAlphaPct)) {
    const dirSecAlpha = isBull ? sectorAlphaPct : -sectorAlphaPct;
    alphaLabel = `${sectorAlphaPct >= 0 ? '+' : ''}${sectorAlphaPct.toFixed(2)}% vs SPY`;
    score += Math.round(clampNum(16 + dirSecAlpha * 4.5, 4, 34));
    evidence.push(
      sectorAlphaPct >= 0
        ? `GICS Sector Alpha: ${sector} outperforming SPY (${alphaLabel})`
        : `GICS Sector Alpha: ${sector} lagging SPY (${alphaLabel})`
    );
  } else {
    score += 12;
    evidence.push(`GICS Sector: ${sector} (benchmark comparison not supplied)`);
  }

  score = Math.min(98, Math.max(25, score));

  return {
    id: 'sector-macro',
    name: 'Sector Alpha & ATR Volatility',
    weightPct: 10,
    score,
    verdict: score >= 70 ? direction : 'NEUTRAL',
    headline: `${sector} · ATR ${atrPct.toFixed(2)}%${alphaLabel !== 'N/A' ? ` (${alphaLabel})` : ''}`,
    evidencePoints: evidence,
    metrics: {
      'ATR Volatility': `${atrPct.toFixed(2)}% ($${atr.toFixed(2)})`,
      'Sector Alpha': alphaLabel,
      'GICS Sector': sector,
      'Volatility Hurdle': atrPct >= 1.0 ? 'PASSED (≥1.0%)' : 'MARGINAL',
    },
  };
}

/**
 * Main 360° Confluence Evaluation Engine — operates strictly on real provided OHLCV candles.
 * Returns `null` cleanly if candles are insufficient (< 30 real bars)
 * so UI components never render invented synthetic prices.
 */
export function evaluateCandidate360Confluence(
  symbol: string,
  providedCandles?: Candle[],
  forcedDirection: 'BULLISH' | 'BEARISH' = 'BULLISH',
  context?: ConfluenceContext
): Candidate360Confluence | null {
  if (!providedCandles || providedCandles.length < 30) {
    return null;
  }

  const globalMatch = lookupGlobalCompany(symbol);
  const sp500Match = SP500_UNIVERSE.find((s) => s.symbol.toUpperCase() === symbol.toUpperCase());

  const stockMeta = globalMatch
    ? {
        symbol: globalMatch.symbol,
        name: globalMatch.name,
        sector: globalMatch.sector,
        subIndustry: globalMatch.subIndustry,
        exchange: globalMatch.exchange,
        currency: globalMatch.currency,
      }
    : sp500Match
    ? {
        symbol: sp500Match.symbol,
        name: sp500Match.name,
        sector: sp500Match.sector,
        subIndustry: sp500Match.subIndustry || 'S&P 500 Constituent',
        exchange: 'US Equities',
        currency: 'USD',
      }
    : {
        symbol: symbol.toUpperCase(),
        name: symbol.toUpperCase(),
        sector: 'Global Equity',
        subIndustry: 'Listed Security',
        exchange: symbol.includes('.ST') ? 'Nasdaq Stockholm' : 'Global Market',
        currency: symbol.includes('.ST') ? 'SEK' : 'USD',
      };

  // Keep live spot price for execution trigger/stop/targets while anchoring daily technical
  // angles onto settled daily bars so unclosed intraday ticks cannot whipsaw daily scores.
  const currentPrice = providedCandles[providedCandles.length - 1].close;
  const { candles } = getSettledDailyCandles(providedCandles, undefined, Date.now(), 30);
  const volMetrics = getLatestVolatilityMetrics(candles, 14);
  const atrVal = volMetrics.atr > 0 ? volMetrics.atr : currentPrice * 0.015;

  const ml4tProfile = evaluateSymbolMl4t1DProfile(providedCandles, forcedDirection);

  const angle1 = evaluateTrullasPillarsAngle(stockMeta.symbol, candles, forcedDirection, context);
  const angle2 = evaluateLuxAlgoAngle(candles, forcedDirection);
  const angle3 = evaluateIndicatorLibraryAngle(
    candles,
    forcedDirection,
    context?.tosSignals,
    context?.relVolStDev
  );
  const angle4 = evaluateCboeAngle(context?.cboeSummary, forcedDirection);
  const angle5 = evaluateSignalWeightingAngle(
    stockMeta.symbol,
    candles,
    context?.recordedStats,
    context?.tosSignals,
    forcedDirection,
    ml4tProfile
  );
  const angle6 = evaluateSectorMacroAngle(
    stockMeta.sector,
    candles,
    context?.sectorAlphaPct,
    context?.relPerfVsSpyPct,
    forcedDirection
  );

  // Normalize across live available engines when CBOE option chain has not been fetched in batch mode
  const cboeAvailable = Boolean(context?.cboeSummary?.chainAvailable);
  const activeEngines = [angle1, angle2, angle3, ...(cboeAvailable ? [angle4] : []), angle5, angle6];
  const activeWeightSum = activeEngines.reduce((sum, a) => sum + a.weightPct, 0) || 100;
  const weightedSum = activeEngines.reduce((sum, a) => sum + a.score * a.weightPct, 0);

  // Unified liquidity & conflict adjustments shared across Watchlist + Confluence 360°
  const matchingTosCount = Array.isArray(context?.tosSignals)
    ? context.tosSignals.filter((s) => s.direction === forcedDirection).length
    : 0;
  const hasMatchingSetup = Boolean(context?.matchingSetup) || angle1.metrics['Divergence Type'] !== 'No Active Divergence';
  const hasTripleMatch = angle1.metrics['Divergence Type'] === 'Triple Divergence';
  const stagnationPenalty =
    context?.isStagnant === true
      ? -10
      : context?.isStagnant === false
      ? 0
      : volMetrics.atrPercent > 0 && volMetrics.atrPercent < 0.85
      ? -Math.round(clampNum((0.85 - volMetrics.atrPercent) / 0.4, 0, 1) * 10)
      : 0;
  let conflictPenalty = 0;
  if ((context?.opposingSetupCount ?? 0) > 0 && !hasMatchingSetup) {
    conflictPenalty -= 8;
  } else if (
    (context?.opposingTosCount ?? 0) >= 2 &&
    (context?.opposingTosCount ?? 0) > matchingTosCount &&
    !hasTripleMatch
  ) {
    conflictPenalty -= 5;
  }

  const ml4tEdgeDelta = ml4tProfile ? ml4tProfile.edgeDeltaPts : 0;

  const compositeScore = Math.min(
    100,
    Math.max(20, Math.round(weightedSum / activeWeightSum) + stagnationPenalty + conflictPenalty + ml4tEdgeDelta)
  );

  const mapped = scoreToUnifiedConvictionGrade(compositeScore);
  const grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'F' = mapped.grade;
  const tier: Candidate360Confluence['confidenceTier'] = mapped.confluenceTier;

  const allBadges: string[] = [];
  if (angle1.metrics['Divergence Type'] === 'Triple Divergence') allBadges.push('MACD Triple Divergence');
  else if (angle1.metrics['Divergence Type'] === 'Double Divergence') allBadges.push('MACD Double Divergence');
  if (angle2.score >= 75) allBadges.push('NWE Envelope Reversal Band');
  if (angle4.score >= 75 && context?.cboeSummary?.chainAvailable) allBadges.push('CBOE Institutional Flow Verified');
  if (angle3.score >= 75) allBadges.push('Anchored VWAP Support');
  if (angle5.score >= 80) allBadges.push('High Empirical Reliability');
  if (angle6.score >= 75) allBadges.push('Sector Alpha Outperformance');
  if (ml4tProfile && ml4tProfile.alignedCount >= 5) {
    allBadges.push('ML4T 1D Quant Consensus');
  }
  const wvfReadout = ml4tProfile?.factors.find((f) => f.id === 'williams_vix_fix');
  if (wvfReadout?.aligned && (wvfReadout.reading.includes('Rev') || wvfReadout.reading.includes('Spike'))) {
    allBadges.push('WVF Panic Reversal');
  }
  if (angle3.evidencePoints.some((e) => e.includes('Stage 4 Markdown'))) {
    allBadges.push('Stage 4 Markdown');
  } else if (angle3.evidencePoints.some((e) => e.includes('Stage 2 Markup'))) {
    allBadges.push('Stage 2 Markup');
  }
  if (Array.isArray(context?.tosSignals)) {
    for (const sig of context.tosSignals.filter((s) => s.direction === forcedDirection).slice(0, 2)) {
      allBadges.push(sig.label);
    }
  }

  const entryTrigger = forcedDirection === 'BULLISH' ? currentPrice * 1.008 : currentPrice * 0.992;
  const stopLoss = forcedDirection === 'BULLISH' ? Math.max(0.01, entryTrigger - 1.2 * atrVal) : entryTrigger + 1.2 * atrVal;
  const target1 =
    forcedDirection === 'BULLISH'
      ? entryTrigger + 1.618 * Math.abs(entryTrigger - stopLoss)
      : Math.max(0.01, entryTrigger - 1.618 * Math.abs(stopLoss - entryTrigger));
  const target2 =
    forcedDirection === 'BULLISH'
      ? entryTrigger + 2.618 * Math.abs(entryTrigger - stopLoss)
      : Math.max(0.01, entryTrigger - 2.618 * Math.abs(stopLoss - entryTrigger));
  const stopDist = Math.max(0.0001, Math.abs(entryTrigger - stopLoss));
  const rrRatio = Number((Math.abs(target1 - entryTrigger) / stopDist).toFixed(2));

  let recommendedAction: Candidate360Confluence['executionPlan']['recommendedAction'] = 'STARTER_BUY';
  let suggestedAllocationPct = 1.0;

  if (grade === 'A+') {
    recommendedAction = 'FULL_TRANCHE_BUY';
    suggestedAllocationPct = 1.5;
  } else if (grade === 'A') {
    recommendedAction = 'FULL_TRANCHE_BUY';
    suggestedAllocationPct = 1.0;
  } else if (grade === 'B') {
    recommendedAction = 'STARTER_BUY';
    suggestedAllocationPct = 0.75;
  } else if (grade === 'C') {
    recommendedAction = 'CAUTION_WAIT';
    suggestedAllocationPct = 0.5;
  } else {
    recommendedAction = 'AVOID';
    suggestedAllocationPct = 0.0;
  }

  const executionReasons = [
    `Grade ${grade} (${compositeScore}%): 6 analytical angles evaluated on ${candles.length} real bars.`,
    ...(ml4tProfile
      ? [
          `ML4T 1D Quant (${ml4tProfile.ml4tScore}%, Δ ${ml4tEdgeDelta >= 0 ? '+' : ''}${ml4tEdgeDelta} pts): ${ml4tProfile.headline} · TB ${ml4tProfile.tripleBarrierConfig}.`,
        ]
      : []),
    `Stop loss calibrated to 1.2x real 14d ATR ($${atrVal.toFixed(2)}) -> $${stopLoss.toFixed(2)}.`,
    `Risk:Reward ratio ${rrRatio}:1 towards Target 1 ($${target1.toFixed(2)}).`,
  ];

  return {
    symbol: stockMeta.symbol,
    companyName: stockMeta.name,
    sector: stockMeta.sector,
    subIndustry: stockMeta.subIndustry,
    exchange: stockMeta.exchange,
    currency: stockMeta.currency,
    price: currentPrice,
    direction: forcedDirection,
    overallScore: compositeScore,
    overallGrade: grade,
    confidenceTier: tier,
    angles: {
      trullasMacd: angle1,
      luxalgoSmc: angle2,
      indicatorLibrary: angle3,
      cboeOptions: angle4,
      signalWeighting: angle5,
      sectorMacro: angle6,
    },
    confirmedEvidenceBadges: allBadges,
    ml4tProfile,
    executionPlan: {
      recommendedAction,
      entryTrigger,
      stopLoss,
      target1,
      target2,
      riskRewardRatio: rrRatio,
      suggestedAllocationPct,
      reasons: executionReasons,
    },
  };
}

/**
 * Ranks candidates using real pre-fetched candle series per symbol
 */
export function rankCandidatesByConfluence(
  entries: Array<{ symbol: string; candles: Candle[]; direction?: 'BULLISH' | 'BEARISH'; context?: ConfluenceContext }>
): Candidate360Confluence[] {
  const list: Candidate360Confluence[] = [];
  for (const item of entries.slice(0, 50)) {
    const res = evaluateCandidate360Confluence(item.symbol, item.candles, item.direction ?? 'BULLISH', item.context);
    if (res) list.push(res);
  }
  return list.sort((a, b) => b.overallScore - a.overallScore);
}
