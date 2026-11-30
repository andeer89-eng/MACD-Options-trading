import { DivergenceSetup } from './trullasStrategy';

export interface RiskSettings {
  accountEquity: number;
  fixedRiskPercent: number; // e.g. 1.0 = 1%
  maxPortfolioLeverage: number; // e.g. 1.5 = 150% equity cap
  maxPositionCapDollar: number; // Absolute max dollar cap per trade
  maxRiskDollarCap: number; // Absolute max dollar risk allowed per trade
}

export const DEFAULT_RISK_SETTINGS: RiskSettings = {
  accountEquity: 25000,
  fixedRiskPercent: 1.0,
  maxPortfolioLeverage: 1.5,
  maxPositionCapDollar: 15000,
  maxRiskDollarCap: 1000,
};

const STORAGE_KEY = 'trullas_risk_settings_v1';

export function loadRiskSettings(): RiskSettings {
  if (typeof window === 'undefined') return DEFAULT_RISK_SETTINGS;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_RISK_SETTINGS;
    return { ...DEFAULT_RISK_SETTINGS, ...JSON.parse(raw) };
  } catch (e) {
    console.error('Failed to load risk settings:', e);
    return DEFAULT_RISK_SETTINGS;
  }
}

export function saveRiskSettings(settings: RiskSettings): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch (e) {
    console.error('Failed to save risk settings:', e);
  }
}

export interface PositionSizeResult {
  entryPrice: number;
  stopLossPrice: number;
  stopLossDistance: number; // |Entry - SL|
  stopLossPercent: number; // % distance
  calculatedDollarRisk: number; // Min(Account * Risk%, RiskCap)
  recommendedShares: number;
  totalPositionValue: number;
  portfolioWeightPercent: number;
  isLeverageCapped: boolean;
  isPositionCapApplied: boolean;
  tranche1Shares: number;
  tranche2Shares: number;
  tranche3Shares: number;
  projectedProfitTP1: number;
  projectedProfitTP2: number;
  projectedProfitTP3: number;
  tradeAllowed: boolean;
  noTradeReason: string | null;
}

export function computePositionSizeFromSetup(
  setup: DivergenceSetup,
  settings: RiskSettings
): PositionSizeResult {
  const isBull = setup.type.includes('BULLISH');
  const direction = isBull ? 1 : -1;
  const entryPrice = Number(setup.triggerPrice);
  const stopLossPrice = Number(setup.stopLoss);
  const targets = [setup.targets?.tp1, setup.targets?.tp2, setup.targets?.tp3].map(Number);
  const numericSettings = [
    settings.accountEquity,
    settings.fixedRiskPercent,
    settings.maxPortfolioLeverage,
    settings.maxPositionCapDollar,
    settings.maxRiskDollarCap,
  ].map(Number);

  if (!Number.isFinite(entryPrice) || entryPrice <= 0 ||
      !Number.isFinite(stopLossPrice) ||
      !targets.every(Number.isFinite) ||
      !numericSettings.every(Number.isFinite) ||
      settings.accountEquity <= 0 ||
      settings.fixedRiskPercent < 0 ||
      settings.maxPortfolioLeverage < 0 ||
      settings.maxPositionCapDollar < 0 ||
      settings.maxRiskDollarCap < 0) {
    throw new Error('Position sizing requires finite prices, positive account equity, and non-negative risk limits.');
  }
  if ((isBull && stopLossPrice >= entryPrice) || (!isBull && stopLossPrice <= entryPrice)) {
    throw new Error('Stop loss must be below entry for bullish trades and above entry for bearish trades.');
  }

  const stopLossDistance = Math.abs(entryPrice - stopLossPrice);
  const stopLossPercent = Number(((stopLossDistance / entryPrice) * 100).toFixed(2));

  // 1. Calculate risk budget. A zero budget is a NO_TRADE, never a forced share.
  const rawRiskDollar = settings.accountEquity * (settings.fixedRiskPercent / 100);
  const calculatedDollarRisk = Math.min(rawRiskDollar, settings.maxRiskDollarCap);

  // 2. Shares based on stop distance.
  const rawSharesFromRisk = Math.floor(calculatedDollarRisk / stopLossDistance);

  // 3. Apply leverage and absolute position caps.
  const maxAllowedPositionDollar = Math.min(
    settings.accountEquity * settings.maxPortfolioLeverage,
    settings.maxPositionCapDollar
  );
  const rawSharesFromCap = Math.floor(maxAllowedPositionDollar / entryPrice);
  const recommendedShares = Math.max(0, Math.min(rawSharesFromRisk, rawSharesFromCap));

  const totalPositionValue = Number((recommendedShares * entryPrice).toFixed(2));
  const portfolioWeightPercent = Number(
    ((totalPositionValue / settings.accountEquity) * 100).toFixed(1)
  );

  const isLeverageCapped = rawSharesFromCap < rawSharesFromRisk;
  const isPositionCapApplied = recommendedShares > 0 &&
    totalPositionValue >= settings.maxPositionCapDollar;

  // 3-Tranche scaling. Zero size remains zero across every tranche.
  const tranche1Shares = Math.floor(recommendedShares * 0.33);
  const tranche2Shares = Math.floor(recommendedShares * 0.33);
  const tranche3Shares = recommendedShares - tranche1Shares - tranche2Shares;

  // Direction-aware target P&L: wrong-side targets remain negative, not false profits.
  const [tp1, tp2, tp3] = targets;
  const projectedProfitTP1 = Number((direction * (tp1 - entryPrice) * recommendedShares).toFixed(2));
  const projectedProfitTP2 = Number((direction * (tp2 - entryPrice) * recommendedShares).toFixed(2));
  const projectedProfitTP3 = Number((direction * (tp3 - entryPrice) * recommendedShares).toFixed(2));
  const tradeAllowed = recommendedShares > 0;

  return {
    entryPrice,
    stopLossPrice,
    stopLossDistance: Number(stopLossDistance.toFixed(2)),
    stopLossPercent,
    calculatedDollarRisk: Number(calculatedDollarRisk.toFixed(2)),
    recommendedShares,
    totalPositionValue,
    portfolioWeightPercent,
    isLeverageCapped,
    isPositionCapApplied,
    tranche1Shares,
    tranche2Shares,
    tranche3Shares,
    projectedProfitTP1,
    projectedProfitTP2,
    projectedProfitTP3,
    tradeAllowed,
    noTradeReason: tradeAllowed ? null : 'NO_TRADE: risk budget or capital constraints allow zero shares.',
  };
}
