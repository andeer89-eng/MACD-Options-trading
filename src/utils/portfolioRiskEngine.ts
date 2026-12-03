import { SP500_UNIVERSE } from '../data/sp500Universe.ts';

export interface PortfolioRiskAccount {
  equity: number;
  day_pnl_pct: number;
  status?: string;
  trading_blocked?: boolean;
  account_blocked?: boolean;
  trade_suspended_by_user?: boolean;
  options_buying_power?: number;
}

export interface PortfolioEquityPoint {
  timestamp: number;
  equity: number;
}

export interface PortfolioRiskPosition {
  symbol: string;
  asset_class?: string;
  qty: number;
  side?: 'long' | 'short' | string;
  market_value: number;
  /** Entry-premium maximum loss for a long option position, in USD. */
  option_max_loss_usd?: number;
  /** Contract per-share option delta in [0, 1] for CALL or [-1, 0] for PUT. */
  delta?: number | null;
  /** Contract per-share option gamma (>= 0). */
  gamma?: number | null;
  /**
   * Contract per-share option vega in USD per 1.00 volatility point (1% IV).
   * Optional: absent or stale values are reported as uncovered, never invented.
   */
  vega?: number | null;
  /**
   * Contract per-share option theta in USD per calendar day. Long options are
   * normally negative; aggregation keeps the position sign.
   */
  theta?: number | null;
  /** Epoch ms timestamp when option Greeks were observed. */
  deltaTimestampMs?: number | null;
  /** Underlying spot price in USD for exact delta dollar exposure. */
  underlyingPrice?: number | null;
  /** Optional explicit GICS/portfolio sector override. */
  sector?: string | null;
  /** Optional contract multiplier (defaults to 100 for OCC options, 1 for equities). */
  multiplier?: number;
}

export interface PortfolioRiskOrder {
  symbol: string;
  asset_class?: string;
  side: 'buy' | 'sell';
  qty: number;
  status: string;
  limit_price?: number | null;
  estimated_exposure_usd?: number;
  /**
   * Optional OPRA Greeks of a working option order. They feed the Vega/Theta
   * aggregate only: order delta stays out of the delta caps because working
   * orders are already covered by gross exposure and short-put collateral.
   */
  vega?: number | null;
  theta?: number | null;
  deltaTimestampMs?: number | null;
}

export interface PortfolioRiskLimits {
  dailyLossLimitPct: number;
  weeklyLossLimitPct: number;
  monthlyLossLimitPct: number;
  maxGrossExposurePct: number;
  maxShortPutCollateralPct: number;
  maxSingleOptionLossPct: number;
  maxHistoryAgeMs: number;
  maxDeltaAgeMs: number;
  maxUnderlyingDeltaPct: number;
  maxSectorDeltaPct: number;
  maxPortfolioStressLossPct: number;
  stressShockPct: number;
  /**
   * Opt-in: halt new entries after this many consecutive lower closes.
   * Disabled unless a caller sets it; the engine never invents this policy.
   */
  maxConsecutiveLosingDays?: number | null;
}

export const DEFAULT_PORTFOLIO_RISK_LIMITS: PortfolioRiskLimits = {
  dailyLossLimitPct: 2,
  weeklyLossLimitPct: 5,
  monthlyLossLimitPct: 8,
  maxGrossExposurePct: 150,
  maxShortPutCollateralPct: 50,
  maxSingleOptionLossPct: 1,
  maxHistoryAgeMs: 90_000,
  maxDeltaAgeMs: 120_000,
  maxUnderlyingDeltaPct: 50,
  maxSectorDeltaPct: 80,
  maxPortfolioStressLossPct: 15,
  stressShockPct: -0.10,
  maxConsecutiveLosingDays: null,
};

export type OptionGreeksCoverageStatus = 'COMPLETE' | 'PARTIAL' | 'NOT_AVAILABLE';

export interface OptionGreeksCoverage {
  optionPositionCount: number;
  optionOrderCount: number;
  vegaPricedCount: number;
  thetaPricedCount: number;
  missingVegaSymbols: string[];
  missingThetaSymbols: string[];
  status: OptionGreeksCoverageStatus;
}

export interface UnderlyingConcentrationSummary {
  underlying: string;
  sector: string;
  stockDeltaUsd: number;
  optionDeltaUsd: number;
  netDeltaUsd: number;
  netDeltaPctOfEquity: number;
  /** Signed USD Vega per 1.00 volatility point across the underlying's options. */
  vegaUsdPerVolPoint: number;
  /** Signed USD Theta per calendar day across the underlying's options. */
  thetaUsdPerDay: number;
  stressedDeltaUsd: number;
  stressPnlUsd: number;
  hasStockAndOptionOverlap: boolean;
  deltaFallbackUsed: boolean;
}

export interface SectorConcentrationSummary {
  sector: string;
  netDeltaUsd: number;
  netDeltaPctOfEquity: number;
  grossDeltaUsd: number;
  vegaUsdPerVolPoint: number;
  thetaUsdPerDay: number;
  stressPnlUsd: number;
}

export interface CrossBotConcentrationReport {
  netDeltaUsd: number;
  grossDeltaUsd: number;
  totalStressPnlUsd: number;
  adverseStressLossUsd: number;
  adverseStressLossPct: number;
  fallbackPositionCount: number;
  staleOrMissingDeltaSymbols: string[];
  /** Signed portfolio Vega per 1.00 volatility point, from priced option positions and opening working orders. */
  netVegaUsdPerVolPoint: number;
  /** Sum of absolute position/order Vega contributions, so long and short do not net out. */
  grossVegaUsdPerVolPoint: number;
  /** Signed portfolio Theta per calendar day, from priced option positions and opening working orders. */
  netThetaUsdPerDay: number;
  optionGreeksCoverage: OptionGreeksCoverage;
  byUnderlying: UnderlyingConcentrationSummary[];
  bySector: SectorConcentrationSummary[];
}

export interface PortfolioRiskReport {
  allowNewEntries: boolean;
  status: 'OK' | 'CAUTION' | 'HALTED' | 'DATA_INVALID';
  equity: number;
  dailyDrawdownPct: number;
  weeklyDrawdownPct: number | null;
  monthlyDrawdownPct: number | null;
  grossExposureUsd: number;
  grossExposurePct: number;
  shortPutCollateralUsd: number;
  shortPutCollateralPct: number;
  crossBotConcentration: CrossBotConcentrationReport;
  reasons: string[];
  evaluatedAt: string;
}

function finitePositive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Accepts zero and negative values (Vega/Theta), rejects missing and non-finite ones. */
function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function baselineAtOrBefore(points: PortfolioEquityPoint[], cutoffMs: number): number | null {
  const eligible = points
    .filter((p) => Number.isFinite(p.timestamp) && p.timestamp * 1000 <= cutoffMs)
    .sort((a, b) => b.timestamp - a.timestamp);
  return eligible.length ? finitePositive(eligible[0].equity) : null;
}

function highWaterMarkSince(
  points: PortfolioEquityPoint[],
  cutoffMs: number,
  baseline: number,
): number {
  const inWindow = points
    .filter((point) => Number.isFinite(point.timestamp) && point.timestamp * 1000 >= cutoffMs)
    .map((point) => finitePositive(point.equity))
    .filter((equity): equity is number => equity !== null);
  return Math.max(baseline, ...inWindow);
}

function parseShortPutCollateral(position: PortfolioRiskPosition): number {
  const symbol = String(position.symbol || '').toUpperCase();
  const match = symbol.match(/^[A-Z]{1,6}(\d{6})P(\d{8})$/);
  const isShort = position.side === 'short' || Number(position.qty) < 0;
  if (!match || !isShort) return 0;
  const strike = Number(match[2]) / 1000;
  const contracts = Math.abs(Number(position.qty));
  return Number.isFinite(strike) && Number.isFinite(contracts) ? strike * 100 * contracts : 0;
}

const SECTOR_BY_SYMBOL = new Map<string, string>(
  SP500_UNIVERSE.map((item) => [item.symbol.toUpperCase(), item.sector]),
);

function parseOccOptionContract(symbol: string): {
  isOption: boolean;
  underlying: string;
  optionType: 'CALL' | 'PUT' | null;
  strike: number;
} {
  const upper = String(symbol || '').trim().toUpperCase();
  const match = upper.match(/^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/);
  if (!match) {
    return {
      isOption: false,
      underlying: upper,
      optionType: null,
      strike: 0,
    };
  }
  return {
    isOption: true,
    underlying: match[1],
    optionType: match[3] === 'C' ? 'CALL' : 'PUT',
    strike: Number(match[4]) / 1000,
  };
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function evaluateCrossBotConcentration(
  positions: PortfolioRiskPosition[],
  orders: PortfolioRiskOrder[],
  equity: number,
  nowMs: number,
  limits: PortfolioRiskLimits,
): CrossBotConcentrationReport {
  const underlyingMap = new Map<
    string,
    {
      underlying: string;
      sector: string;
      stockDeltaUsd: number;
      optionDeltaUsd: number;
      vegaUsdPerVolPoint: number;
      thetaUsdPerDay: number;
      stressedDeltaUsd: number;
      stressPnlUsd: number;
      hasStock: boolean;
      hasOption: boolean;
      deltaFallbackUsed: boolean;
    }
  >();
  const staleOrMissingDeltaSymbols: string[] = [];
  const missingVegaSymbols: string[] = [];
  const missingThetaSymbols: string[] = [];
  let fallbackPositionCount = 0;
  let optionPositionCount = 0;
  let optionOrderCount = 0;
  let vegaPricedCount = 0;
  let thetaPricedCount = 0;
  let grossVegaUsdPerVolPointRaw = 0;
  // Remaining option quantity per held symbol, consumed by opposite-side
  // working orders. A close order must not net away a position that is still
  // held until the broker fills it.
  const heldOptionQtyBySymbol = new Map<string, { side: 'long' | 'short'; remainingQty: number }>();

  const ensureUnderlying = (underlying: string, sector: string) => {
    let entry = underlyingMap.get(underlying);
    if (!entry) {
      entry = {
        underlying,
        sector,
        stockDeltaUsd: 0,
        optionDeltaUsd: 0,
        vegaUsdPerVolPoint: 0,
        thetaUsdPerDay: 0,
        stressedDeltaUsd: 0,
        stressPnlUsd: 0,
        hasStock: false,
        hasOption: false,
        deltaFallbackUsed: false,
      };
      underlyingMap.set(underlying, entry);
    }
    return entry;
  };

  for (const pos of positions) {
    const rawSym = String(pos.symbol || '').trim().toUpperCase();
    if (!rawSym) continue;
    const occ = parseOccOptionContract(rawSym);
    const isOption = occ.isOption || pos.asset_class === 'us_option';
    const underlying = occ.underlying || rawSym;
    const sector =
      (typeof pos.sector === 'string' && pos.sector.trim()) ||
      SECTOR_BY_SYMBOL.get(underlying) ||
      'Unclassified';

    const rawQty = Number(pos.qty) || 0;
    const absQty = Math.abs(rawQty);
    if (absQty <= 0) continue;
    const isShort = pos.side === 'short' || rawQty < 0;
    const signedQ = isShort ? -absQty : absQty;

    const entry = ensureUnderlying(underlying, sector);

    if (!isOption) {
      const spot =
        finitePositive(pos.underlyingPrice) ??
        (absQty > 0 && Math.abs(Number(pos.market_value) || 0) > 0
          ? Math.abs(Number(pos.market_value)) / absQty
          : 0);
      const deltaUsd = signedQ * 1.0 * 1 * spot;
      const dS = spot * limits.stressShockPct;
      const stressPnl = signedQ * 1 * (1.0 * dS);
      entry.stockDeltaUsd += deltaUsd;
      entry.stressedDeltaUsd += deltaUsd;
      entry.stressPnlUsd += stressPnl;
      entry.hasStock = true;
      continue;
    }

    entry.hasOption = true;
    heldOptionQtyBySymbol.set(rawSym, {
      side: isShort ? 'short' : 'long',
      remainingQty: absQty,
    });
    const optionType: 'CALL' | 'PUT' = occ.optionType ?? 'PUT';
    const multiplier = finitePositive(pos.multiplier) ?? 100;
    const spot = finitePositive(pos.underlyingPrice) ?? (occ.strike > 0 ? occ.strike : 0);

    const deltaTs = pos.deltaTimestampMs;
    const deltaAgeOk =
      deltaTs === undefined ||
      deltaTs === null ||
      (Number.isFinite(deltaTs) && nowMs - Number(deltaTs) >= 0 && nowMs - Number(deltaTs) <= limits.maxDeltaAgeMs);

    const rawDelta = pos.delta;
    const deltaInContractBounds =
      typeof rawDelta === 'number' &&
      Number.isFinite(rawDelta) &&
      (optionType === 'CALL' ? rawDelta >= -0.001 && rawDelta <= 1.001 : rawDelta >= -1.001 && rawDelta <= 0.001);

    let contractDelta: number;
    let contractGamma = 0;
    let usedFallback = false;

    if (deltaInContractBounds && deltaAgeOk) {
      contractDelta = clampNumber(
        rawDelta!,
        optionType === 'CALL' ? 0 : -1,
        optionType === 'CALL' ? 1 : 0,
      );
      if (typeof pos.gamma === 'number' && Number.isFinite(pos.gamma) && pos.gamma >= 0) {
        contractGamma = pos.gamma;
      }
    } else {
      usedFallback = true;
      fallbackPositionCount += 1;
      staleOrMissingDeltaSymbols.push(rawSym);
      // Conservative ±1.0 fallback contract delta (never 0) preserving position & contract sign:
      // CALL -> +1.0 (Long Call = +1, Short Call = -1); PUT -> -1.0 (Long Put = -1, Short Put = +1)
      contractDelta = optionType === 'CALL' ? 1.0 : -1.0;
    }

    const deltaExposureUsd = signedQ * contractDelta * multiplier * spot;
    const dS = spot * limits.stressShockPct; // negative on -10% drop
    const stressedSpot = Math.max(0, spot + dS);
    const stressedContractDelta = usedFallback
      ? contractDelta
      : clampNumber(
          contractDelta + contractGamma * dS,
          optionType === 'CALL' ? 0 : -1,
          optionType === 'CALL' ? 1 : 0,
        );
    const stressedDeltaUsd = signedQ * stressedContractDelta * multiplier * stressedSpot;
    const stressPnl = signedQ * multiplier * (contractDelta * dS + 0.5 * contractGamma * dS * dS);

    entry.optionDeltaUsd += deltaExposureUsd;
    entry.stressedDeltaUsd += stressedDeltaUsd;
    entry.stressPnlUsd += stressPnl;
    if (usedFallback) entry.deltaFallbackUsed = true;

    // Vega/Theta share the Greeks observation timestamp. A missing or stale
    // value is reported as uncovered; the engine never fabricates a Greek.
    optionPositionCount += 1;
    const rawVega = finiteNumber(pos.vega);
    if (rawVega !== null && deltaAgeOk) {
      const vegaContribution = signedQ * rawVega * multiplier;
      entry.vegaUsdPerVolPoint += vegaContribution;
      grossVegaUsdPerVolPointRaw += Math.abs(vegaContribution);
      vegaPricedCount += 1;
    } else {
      missingVegaSymbols.push(rawSym);
    }
    const rawTheta = finiteNumber(pos.theta);
    if (rawTheta !== null && deltaAgeOk) {
      entry.thetaUsdPerDay += signedQ * rawTheta * multiplier;
      thetaPricedCount += 1;
    } else {
      missingThetaSymbols.push(rawSym);
    }
  }

  // Opening option orders contribute Vega/Theta only. Working orders that close
  // an existing position are excluded until the fill, so they cannot net away
  // exposure that is still held. Delta for unfilled orders remains modeled
  // through gross exposure and short-put collateral above.
  for (const order of orders) {
    const rawSym = String(order.symbol || '').trim().toUpperCase();
    if (!rawSym) continue;
    const occ = parseOccOptionContract(rawSym);
    const isOption = occ.isOption || order.asset_class === 'us_option';
    if (!isOption) continue;
    const absQty = Math.abs(Number(order.qty) || 0);
    if (absQty <= 0) continue;
    const orderSide: 'long' | 'short' = order.side === 'sell' ? 'short' : 'long';
    const held = heldOptionQtyBySymbol.get(rawSym);
    let effectiveQty = absQty;
    if (held && held.side !== orderSide) {
      const closingQty = Math.min(held.remainingQty, effectiveQty);
      held.remainingQty -= closingQty;
      effectiveQty -= closingQty;
      if (effectiveQty <= 0) continue;
    }
    const signedQ = orderSide === 'short' ? -effectiveQty : effectiveQty;
    const underlying = occ.underlying || rawSym;
    const sector = SECTOR_BY_SYMBOL.get(underlying) || 'Unclassified';
    const entry = ensureUnderlying(underlying, sector);

    const ts = order.deltaTimestampMs;
    const ageOk =
      ts === undefined ||
      ts === null ||
      (Number.isFinite(ts) && nowMs - Number(ts) >= 0 && nowMs - Number(ts) <= limits.maxDeltaAgeMs);

    optionOrderCount += 1;
    const orderVega = finiteNumber(order.vega);
    if (orderVega !== null && ageOk) {
      const vegaContribution = signedQ * orderVega * 100;
      entry.vegaUsdPerVolPoint += vegaContribution;
      grossVegaUsdPerVolPointRaw += Math.abs(vegaContribution);
      vegaPricedCount += 1;
    } else {
      missingVegaSymbols.push(rawSym);
    }
    const orderTheta = finiteNumber(order.theta);
    if (orderTheta !== null && ageOk) {
      entry.thetaUsdPerDay += signedQ * orderTheta * 100;
      thetaPricedCount += 1;
    } else {
      missingThetaSymbols.push(rawSym);
    }
  }

  const byUnderlying: UnderlyingConcentrationSummary[] = [...underlyingMap.values()]
    .map((u) => {
      const netDeltaUsd = Number((u.stockDeltaUsd + u.optionDeltaUsd).toFixed(2));
      return {
        underlying: u.underlying,
        sector: u.sector,
        stockDeltaUsd: Number(u.stockDeltaUsd.toFixed(2)),
        optionDeltaUsd: Number(u.optionDeltaUsd.toFixed(2)),
        netDeltaUsd,
        netDeltaPctOfEquity: equity > 0 ? Number(((netDeltaUsd / equity) * 100).toFixed(2)) : 0,
        vegaUsdPerVolPoint: Number(u.vegaUsdPerVolPoint.toFixed(2)),
        thetaUsdPerDay: Number(u.thetaUsdPerDay.toFixed(2)),
        stressedDeltaUsd: Number(u.stressedDeltaUsd.toFixed(2)),
        stressPnlUsd: Number(u.stressPnlUsd.toFixed(2)),
        hasStockAndOptionOverlap: u.hasStock && u.hasOption,
        deltaFallbackUsed: u.deltaFallbackUsed,
      };
    })
    .sort((a, b) => Math.abs(b.netDeltaUsd) - Math.abs(a.netDeltaUsd));

  const sectorMap = new Map<
    string,
    {
      netDeltaUsd: number;
      grossDeltaUsd: number;
      vegaUsdPerVolPoint: number;
      thetaUsdPerDay: number;
      stressPnlUsd: number;
    }
  >();
  for (const u of byUnderlying) {
    const cur = sectorMap.get(u.sector) ?? {
      netDeltaUsd: 0,
      grossDeltaUsd: 0,
      vegaUsdPerVolPoint: 0,
      thetaUsdPerDay: 0,
      stressPnlUsd: 0,
    };
    cur.netDeltaUsd += u.netDeltaUsd;
    cur.grossDeltaUsd += Math.abs(u.netDeltaUsd);
    cur.vegaUsdPerVolPoint += u.vegaUsdPerVolPoint;
    cur.thetaUsdPerDay += u.thetaUsdPerDay;
    cur.stressPnlUsd += u.stressPnlUsd;
    sectorMap.set(u.sector, cur);
  }

  const bySector: SectorConcentrationSummary[] = [...sectorMap.entries()]
    .map(([sector, s]) => ({
      sector,
      netDeltaUsd: Number(s.netDeltaUsd.toFixed(2)),
      netDeltaPctOfEquity: equity > 0 ? Number(((s.netDeltaUsd / equity) * 100).toFixed(2)) : 0,
      grossDeltaUsd: Number(s.grossDeltaUsd.toFixed(2)),
      vegaUsdPerVolPoint: Number(s.vegaUsdPerVolPoint.toFixed(2)),
      thetaUsdPerDay: Number(s.thetaUsdPerDay.toFixed(2)),
      stressPnlUsd: Number(s.stressPnlUsd.toFixed(2)),
    }))
    .sort((a, b) => Math.abs(b.netDeltaUsd) - Math.abs(a.netDeltaUsd));

  const netDeltaUsd = Number(byUnderlying.reduce((sum, u) => sum + u.netDeltaUsd, 0).toFixed(2));
  const grossDeltaUsd = Number(
    byUnderlying.reduce((sum, u) => sum + Math.abs(u.netDeltaUsd), 0).toFixed(2),
  );
  const totalStressPnlUsd = Number(
    byUnderlying.reduce((sum, u) => sum + u.stressPnlUsd, 0).toFixed(2),
  );
  const adverseStressLossUsd = Number(
    byUnderlying.reduce((sum, u) => sum + Math.max(0, -u.stressPnlUsd), 0).toFixed(2),
  );
  const adverseStressLossPct =
    equity > 0 ? Number(((adverseStressLossUsd / equity) * 100).toFixed(2)) : 0;

  const netVegaUsdPerVolPoint = Number(
    byUnderlying.reduce((sum, u) => sum + u.vegaUsdPerVolPoint, 0).toFixed(2),
  );
  const grossVegaUsdPerVolPoint = Number(grossVegaUsdPerVolPointRaw.toFixed(2));
  const netThetaUsdPerDay = Number(
    byUnderlying.reduce((sum, u) => sum + u.thetaUsdPerDay, 0).toFixed(2),
  );
  const optionExposureCount = optionPositionCount + optionOrderCount;
  const optionGreeksCoverage: OptionGreeksCoverage = {
    optionPositionCount,
    optionOrderCount,
    vegaPricedCount,
    thetaPricedCount,
    missingVegaSymbols,
    missingThetaSymbols,
    status:
      optionExposureCount === 0 ||
      (vegaPricedCount === optionExposureCount && thetaPricedCount === optionExposureCount)
        ? 'COMPLETE'
        : vegaPricedCount === 0 && thetaPricedCount === 0
          ? 'NOT_AVAILABLE'
          : 'PARTIAL',
  };

  return {
    netDeltaUsd,
    grossDeltaUsd,
    totalStressPnlUsd,
    adverseStressLossUsd,
    adverseStressLossPct,
    fallbackPositionCount,
    staleOrMissingDeltaSymbols,
    netVegaUsdPerVolPoint,
    grossVegaUsdPerVolPoint,
    netThetaUsdPerDay,
    optionGreeksCoverage,
    byUnderlying,
    bySector,
  };
}

/**
 * Counts completed sessions that closed lower than the session before. This is
 * the slow-bleed pattern the percentage limits miss: every day can stay under
 * the 2% daily limit while the account still grinds down.
 *
 * Only finished sessions count. Today's point is still moving, so an intraday
 * dip that recovers by the close must not extend the streak (and the live
 * equity is never folded in as if the day had already closed lower).
 */
function consecutiveLosingSessions(history: PortfolioEquityPoint[], now: Date): number {
  const today = now.toISOString().slice(0, 10);
  const lastEquityByDay = new Map<string, number>();
  for (const point of [...history].sort((a, b) => a.timestamp - b.timestamp)) {
    if (!Number.isFinite(point.timestamp) || !Number.isFinite(point.equity)) continue;
    const day = new Date(point.timestamp * 1000).toISOString().slice(0, 10);
    if (day >= today) continue;
    lastEquityByDay.set(day, point.equity);
  }
  const sessions = [...lastEquityByDay.values()];
  let streak = 0;
  for (let index = sessions.length - 1; index > 0; index--) {
    if (sessions[index] >= sessions[index - 1]) break;
    streak++;
  }
  return streak;
}

export function evaluatePortfolioRisk(params: {
  account: PortfolioRiskAccount | null | undefined;
  positions: PortfolioRiskPosition[];
  openOrders: PortfolioRiskOrder[];
  equityHistory: PortfolioEquityPoint[];
  fetchedAt: string;
  now?: Date;
  limits?: Partial<PortfolioRiskLimits>;
}): PortfolioRiskReport {
  const limits = { ...DEFAULT_PORTFOLIO_RISK_LIMITS, ...(params.limits || {}) };
  const now = params.now || new Date();
  const equity = finitePositive(params.account?.equity) ?? 0;
  const reasons: string[] = [];
  const ageMs = Date.parse(params.fetchedAt) >= 0 ? now.getTime() - Date.parse(params.fetchedAt) : Infinity;

  if (!params.account || equity <= 0) reasons.push('Broker account equity is missing or invalid.');
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > limits.maxHistoryAgeMs) {
    reasons.push('Broker overview is stale; refresh account and positions before opening risk.');
  }
  if (!params.account || !Number.isFinite(params.account.day_pnl_pct)) {
    reasons.push('Daily broker P&L is unavailable.');
  }
  if (params.account?.status && params.account.status !== 'ACTIVE') {
    reasons.push(`Broker account status is ${params.account.status}; new entries are disabled.`);
  }
  if (params.account?.trading_blocked || params.account?.account_blocked || params.account?.trade_suspended_by_user) {
    reasons.push('Broker account trading is blocked or suspended.');
  }

  const dailyDrawdownPct = Math.max(0, -(Number(params.account?.day_pnl_pct) || 0));
  if (dailyDrawdownPct >= limits.dailyLossLimitPct) {
    reasons.push(`Daily drawdown ${dailyDrawdownPct.toFixed(2)}% reached ${limits.dailyLossLimitPct}% limit.`);
  }

  const history = (Array.isArray(params.equityHistory) ? params.equityHistory : []).filter(
    (point) =>
      Number.isFinite(Number(point?.timestamp)) &&
      Number(point.timestamp) > 0 &&
      Number.isFinite(Number(point?.equity)) &&
      Number(point.equity) > 0,
  );
  const earliestPoint = history.reduce<PortfolioEquityPoint | null>(
    (earliest, point) => (!earliest || point.timestamp < earliest.timestamp ? point : earliest),
    null,
  );
  const weekCutoffMs = now.getTime() - 7 * 86_400_000;
  const monthCutoffMs = now.getTime() - 30 * 86_400_000;
  const rawWeekBaseline = baselineAtOrBefore(history, weekCutoffMs);
  const rawMonthBaseline = baselineAtOrBefore(history, monthCutoffMs);
  const weekBaseline =
    rawWeekBaseline !== null
      ? rawWeekBaseline
      : history.length >= 2 && earliestPoint && earliestPoint.timestamp * 1000 > weekCutoffMs
        ? earliestPoint.equity
        : null;
  const monthBaseline =
    rawMonthBaseline !== null
      ? rawMonthBaseline
      : history.length >= 2 && earliestPoint && earliestPoint.timestamp * 1000 > monthCutoffMs
        ? earliestPoint.equity
        : null;
  // Loss limits are peak-to-trough drawdowns within each rolling window.
  // Young accounts (<30d or <7d) anchor at their earliest recorded inception
  // point while accounts with zero valid equity history still fail closed.
  const weeklyEffectiveCutoffMs = rawWeekBaseline !== null || !earliestPoint
    ? weekCutoffMs
    : earliestPoint.timestamp * 1000;
  const monthlyEffectiveCutoffMs = rawMonthBaseline !== null || !earliestPoint
    ? monthCutoffMs
    : earliestPoint.timestamp * 1000;
  const weeklyHighWaterMark = weekBaseline === null
    ? null
    : highWaterMarkSince(history, weeklyEffectiveCutoffMs, weekBaseline);
  const monthlyHighWaterMark = monthBaseline === null
    ? null
    : highWaterMarkSince(history, monthlyEffectiveCutoffMs, monthBaseline);
  const weeklyDrawdownPct = weeklyHighWaterMark !== null && equity > 0
    ? Number((Math.max(0, (weeklyHighWaterMark - equity) / weeklyHighWaterMark) * 100).toFixed(2))
    : null;
  const monthlyDrawdownPct = monthlyHighWaterMark !== null && equity > 0
    ? Number((Math.max(0, (monthlyHighWaterMark - equity) / monthlyHighWaterMark) * 100).toFixed(2))
    : null;

  if (weeklyDrawdownPct === null) reasons.push('Weekly equity baseline unavailable; fail-closed for new entries.');
  else if (weeklyDrawdownPct >= limits.weeklyLossLimitPct) reasons.push(`Weekly drawdown ${weeklyDrawdownPct.toFixed(2)}% reached ${limits.weeklyLossLimitPct}% limit.`);
  if (monthlyDrawdownPct === null) reasons.push('Monthly equity baseline unavailable; fail-closed for new entries.');
  else if (monthlyDrawdownPct >= limits.monthlyLossLimitPct) reasons.push(`Monthly drawdown ${monthlyDrawdownPct.toFixed(2)}% reached ${limits.monthlyLossLimitPct}% limit.`);

  const losingDayLimit = limits.maxConsecutiveLosingDays;
  const losingSessionStreak = consecutiveLosingSessions(history, now);
  if (
    typeof losingDayLimit === 'number' &&
    Number.isFinite(losingDayLimit) &&
    losingDayLimit > 0 &&
    losingSessionStreak >= losingDayLimit
  ) {
    reasons.push(
      `Equity closed lower on ${losingSessionStreak} consecutive sessions (limit ${losingDayLimit}); new entries are disabled until the streak breaks.`,
    );
  }

  const positions = Array.isArray(params.positions) ? params.positions : [];
  const openOrders = (Array.isArray(params.openOrders) ? params.openOrders : [])
    .filter((o) => ['new', 'accepted', 'pending_new', 'partially_filled', 'held', 'pending_replace'].includes(String(o.status).toLowerCase()));

  // A naked short call has theoretically unbounded loss. The current risk
  // model does not certify covered-call deliverables, so any such broker
  // exposure blocks new risk until it is closed or separately modeled.
  for (const position of positions) {
    const symbol = String(position.symbol || '').toUpperCase();
    const isShort = position.side === 'short' || Number(position.qty) < 0;
    if (isShort && /^[A-Z]{1,6}\d{6}C\d{8}$/.test(symbol)) {
      reasons.push(`Unmodeled short-call position ${symbol}; new entries are disabled until it is closed or covered-call risk is certified.`);
    }
  }
  for (const order of openOrders) {
    const symbol = String(order.symbol || '').toUpperCase();
    if (order.side === 'sell' && /^[A-Z]{1,6}\d{6}C\d{8}$/.test(symbol)) {
      reasons.push(`Unmodeled short-call working order ${symbol}; new entries are disabled.`);
    }
  }

  const positionExposure = positions.reduce((sum, p) => {
    const symbol = String(p.symbol || '').toUpperCase();
    const isLongOption = (p.asset_class === 'us_option' || /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol)) &&
      (p.side === 'long' || Number(p.qty) > 0);
    const markExposure = Math.abs(Number(p.market_value) || 0);
    const maxLossExposure = isLongOption ? Math.max(0, Number(p.option_max_loss_usd) || 0) : 0;
    return sum + Math.max(markExposure, maxLossExposure);
  }, 0);

  const pendingExposure = openOrders.reduce((sum, order) => {
    const symbol = String(order.symbol || '').toUpperCase();
    const isOption = order.asset_class === 'us_option' || /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol);
    if (!isOption) return sum + Math.max(0, Number(order.estimated_exposure_usd) || 0);
    if (order.side === 'buy') {
      // Long option max loss is the full premium paid, not a directional delta
      // approximation. The service supplies a fresh OPRA ask or limit-price cap.
      return sum + Math.max(0, Number(order.estimated_exposure_usd) || 0);
    }
    const put = symbol.match(/^[A-Z]{1,6}(\d{6})P(\d{8})$/);
    if (!put) return sum;
    return sum + (Number(put[2]) / 1000) * 100 * Math.max(0, Number(order.qty) || 0);
  }, 0);
  const shortPutCollateralUsd = positions.reduce((sum, p) => sum + parseShortPutCollateral(p), 0) +
    openOrders.reduce((sum, o) => {
      const m = String(o.symbol || '').toUpperCase().match(/^[A-Z]{1,6}\d{6}P(\d{8})$/);
      if (o.side !== 'sell' || !m) return sum;
      return sum + (Number(m[1]) / 1000) * 100 * Math.max(0, Number(o.qty) || 0);
    }, 0);
  const grossExposureUsd = positionExposure + pendingExposure;
  const grossExposurePct = equity > 0 ? (grossExposureUsd / equity) * 100 : 0;
  const shortPutCollateralPct = equity > 0 ? (shortPutCollateralUsd / equity) * 100 : 0;

  if (grossExposurePct >= limits.maxGrossExposurePct) {
    reasons.push(`Gross exposure ${grossExposurePct.toFixed(1)}% reached ${limits.maxGrossExposurePct}% cap.`);
  }
  if (shortPutCollateralPct >= limits.maxShortPutCollateralPct) {
    reasons.push(`Cash-secured put collateral ${shortPutCollateralPct.toFixed(1)}% reached ${limits.maxShortPutCollateralPct}% equity cap.`);
  }

  const crossBotConcentration = evaluateCrossBotConcentration(
    positions,
    openOrders,
    equity,
    now.getTime(),
    limits,
  );
  if (equity > 0) {
    for (const u of crossBotConcentration.byUnderlying) {
      if (Math.abs(u.netDeltaPctOfEquity) > limits.maxUnderlyingDeltaPct) {
        reasons.push(
          `Cross-bot underlying delta exposure for ${u.underlying} (${u.netDeltaPctOfEquity.toFixed(1)}%) exceeds ${limits.maxUnderlyingDeltaPct}% cap.`,
        );
      }
    }
    for (const sec of crossBotConcentration.bySector) {
      if (Math.abs(sec.netDeltaPctOfEquity) > limits.maxSectorDeltaPct) {
        reasons.push(
          `Cross-bot sector delta exposure for ${sec.sector} (${sec.netDeltaPctOfEquity.toFixed(1)}%) exceeds ${limits.maxSectorDeltaPct}% cap.`,
        );
      }
    }
    if (crossBotConcentration.adverseStressLossPct > limits.maxPortfolioStressLossPct) {
      reasons.push(
        `Cross-bot -10% underlying stress loss (${crossBotConcentration.adverseStressLossPct.toFixed(1)}%) exceeds ${limits.maxPortfolioStressLossPct}% equity limit.`,
      );
    }
  }

  const hardHalt = reasons.length > 0;
  const nearLimit = dailyDrawdownPct >= limits.dailyLossLimitPct * 0.75 ||
    (weeklyDrawdownPct !== null && weeklyDrawdownPct >= limits.weeklyLossLimitPct * 0.75) ||
    (monthlyDrawdownPct !== null && monthlyDrawdownPct >= limits.monthlyLossLimitPct * 0.75) ||
    grossExposurePct >= limits.maxGrossExposurePct * 0.9 ||
    shortPutCollateralPct >= limits.maxShortPutCollateralPct * 0.9 ||
    crossBotConcentration.adverseStressLossPct >= limits.maxPortfolioStressLossPct * 0.85;

  return {
    allowNewEntries: !hardHalt,
    status: hardHalt ? (reasons.some((r) => r.includes('unavailable') || r.includes('stale') || r.includes('invalid')) ? 'DATA_INVALID' : 'HALTED') : nearLimit ? 'CAUTION' : 'OK',
    equity,
    dailyDrawdownPct: Number(dailyDrawdownPct.toFixed(2)),
    weeklyDrawdownPct,
    monthlyDrawdownPct,
    grossExposureUsd: Number(grossExposureUsd.toFixed(2)),
    grossExposurePct: Number(grossExposurePct.toFixed(2)),
    shortPutCollateralUsd: Number(shortPutCollateralUsd.toFixed(2)),
    shortPutCollateralPct: Number(shortPutCollateralPct.toFixed(2)),
    crossBotConcentration,
    reasons,
    evaluatedAt: now.toISOString(),
  };
}

export function evaluateLongOptionOrderRisk(params: {
  symbol: string;
  contracts: number;
  premiumPerShare: number;
  equity: number;
  maxSingleOptionLossPct?: number;
}): { allowed: boolean; maxLossUsd: number; maxLossPct: number; reason?: string } {
  const isOption = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(String(params.symbol || '').toUpperCase());
  const contracts = Number(params.contracts);
  const premium = Number(params.premiumPerShare);
  const equity = finitePositive(params.equity) ?? 0;
  if (!isOption || !Number.isInteger(contracts) || contracts <= 0 ||
      !Number.isFinite(premium) || premium <= 0 || equity <= 0) {
    return { allowed: false, maxLossUsd: 0, maxLossPct: 0, reason: 'Invalid long-option risk inputs.' };
  }
  const maxLossUsd = premium * 100 * contracts;
  const maxLossPct = (maxLossUsd / equity) * 100;
  const limit = params.maxSingleOptionLossPct ?? DEFAULT_PORTFOLIO_RISK_LIMITS.maxSingleOptionLossPct;
  return {
    allowed: maxLossPct <= limit,
    maxLossUsd: Number(maxLossUsd.toFixed(2)),
    maxLossPct: Number(maxLossPct.toFixed(2)),
    ...(maxLossPct > limit ? {
      reason: `Worst-case long-option premium loss ${maxLossPct.toFixed(2)}% exceeds ${limit}% equity per-trade limit.`,
    } : {}),
  };
}

export function evaluateShortPutOrderRisk(params: {
  symbol: string;
  contracts: number;
  premiumPerShare: number;
  equity: number;
  maxSingleOptionLossPct?: number;
}): { allowed: boolean; maxLossUsd: number; maxLossPct: number; reason?: string } {
  const match = String(params.symbol || '').toUpperCase().match(/^[A-Z]{1,6}\d{6}P(\d{8})$/);
  const strike = match ? Number(match[1]) / 1000 : 0;
  const contracts = Number(params.contracts);
  const premium = Number(params.premiumPerShare);
  const equity = finitePositive(params.equity) ?? 0;
  if (!match || !Number.isInteger(contracts) || contracts <= 0 || !Number.isFinite(premium) || premium < 0 || equity <= 0) {
    return { allowed: false, maxLossUsd: 0, maxLossPct: 0, reason: 'Invalid short-put risk inputs.' };
  }
  const maxLossUsd = Math.max(0, strike * 100 * contracts - premium * 100 * contracts);
  const maxLossPct = (maxLossUsd / equity) * 100;
  const limit = params.maxSingleOptionLossPct ?? DEFAULT_PORTFOLIO_RISK_LIMITS.maxSingleOptionLossPct;
  return {
    allowed: maxLossPct <= limit,
    maxLossUsd: Number(maxLossUsd.toFixed(2)),
    maxLossPct: Number(maxLossPct.toFixed(2)),
    ...(maxLossPct > limit ? { reason: `Worst-case short-put loss ${maxLossPct.toFixed(2)}% exceeds ${limit}% equity per-trade limit.` } : {}),
  };
}

/** One in-tab lock shared by the equity and options automation managers. */
let activeCycleOwner: string | null = null;
export function acquirePortfolioCycleLock(owner: string): (() => void) | null {
  if (activeCycleOwner) return null;
  activeCycleOwner = owner;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activeCycleOwner === owner) activeCycleOwner = null;
  };
}
