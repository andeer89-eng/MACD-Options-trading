import { calculateBlackScholesGreeks } from './cboeOptionsEngine.ts';

export interface ParsedOccOption {
  underlying: string;
  expirationDate: string;
  optionType: 'CALL' | 'PUT';
  strike: number;
}

export interface EstimatedOptionGreeks {
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  impliedVolatility: number;
}

export function parseOccOptionFull(occSymbol: string): ParsedOccOption | null {
  const clean = String(occSymbol || '').trim().toUpperCase();
  const match = clean.match(/^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/);
  if (!match) return null;
  const underlying = match[1];
  const year = 2000 + parseInt(match[2], 10);
  const month = match[3];
  const day = match[4];
  const optionType = match[5] === 'C' ? 'CALL' : 'PUT';
  const strike = Number(match[6]) / 1000;
  if (!Number.isFinite(strike) || strike <= 0) return null;
  const expirationDate = `${year}-${month}-${day}`;
  if (!Number.isFinite(Date.parse(`${expirationDate}T20:00:00.000Z`))) return null;
  return { underlying, expirationDate, optionType, strike };
}

export function solveImpliedVolatility(params: {
  spotPrice: number;
  strike: number;
  timeToExpirationYears: number;
  optionType: 'CALL' | 'PUT';
  optionMidPrice: number;
  riskFreeRate?: number;
}): number | null {
  const { spotPrice, strike, timeToExpirationYears, optionType, optionMidPrice } = params;
  const r = params.riskFreeRate ?? 0.045;
  if (!(spotPrice > 0) || !(strike > 0) || !(timeToExpirationYears > 0) || !(optionMidPrice > 0)) {
    return null;
  }

  // Intrinsic lower bound check so deep ITM/below-intrinsic quotes fall back cleanly.
  const discountedStrike = strike * Math.exp(-r * timeToExpirationYears);
  const intrinsic =
    optionType === 'CALL'
      ? Math.max(0, spotPrice - discountedStrike)
      : Math.max(0, discountedStrike - spotPrice);
  if (optionMidPrice < intrinsic * 0.98) {
    return null;
  }

  let low = 0.03;
  let high = 3.0;
  for (let i = 0; i < 28; i++) {
    const midVol = (low + high) / 2;
    const bs = calculateBlackScholesGreeks(spotPrice, strike, timeToExpirationYears, r, midVol, optionType);
    if (bs.price > optionMidPrice) {
      high = midVol;
    } else {
      low = midVol;
    }
    if (high - low < 0.0005) break;
  }
  const solved = (low + high) / 2;
  return Number(Math.max(0.05, Math.min(2.5, solved)).toFixed(4));
}

export function estimateBlackScholesOptionGreeks(params: {
  symbol: string;
  spotPrice: number;
  bidPrice?: number | null;
  askPrice?: number | null;
  impliedVolatility?: number | null;
  nowMs?: number;
  riskFreeRate?: number;
}): EstimatedOptionGreeks | null {
  const parsed = parseOccOptionFull(params.symbol);
  if (!parsed || !(params.spotPrice > 0)) return null;

  const nowMs = params.nowMs ?? Date.now();
  // US equity/index options expire at 16:00 ET (~20:00 UTC / 21:00 UTC).
  const expiryMs = Date.parse(`${parsed.expirationDate}T20:00:00.000Z`);
  if (!Number.isFinite(expiryMs)) return null;
  const msRemaining = Math.max(86_400_000, expiryMs - nowMs);
  const T = Math.max(1 / 365, msRemaining / (365 * 86_400_000));
  const r = params.riskFreeRate ?? 0.045;

  let iv =
    params.impliedVolatility !== undefined &&
    params.impliedVolatility !== null &&
    Number.isFinite(params.impliedVolatility) &&
    params.impliedVolatility > 0.01 &&
    params.impliedVolatility < 5
      ? params.impliedVolatility
      : null;

  if (iv === null) {
    const bid = params.bidPrice ?? null;
    const ask = params.askPrice ?? null;
    const mid =
      bid !== null && ask !== null && bid > 0 && ask >= bid
        ? (bid + ask) / 2
        : ask !== null && ask > 0
          ? ask
          : bid !== null && bid > 0
            ? bid
            : null;
    if (mid !== null) {
      iv = solveImpliedVolatility({
        spotPrice: params.spotPrice,
        strike: parsed.strike,
        timeToExpirationYears: T,
        optionType: parsed.optionType,
        optionMidPrice: mid,
        riskFreeRate: r,
      });
    }
  }

  const sigma = iv ?? 0.25;
  const bs = calculateBlackScholesGreeks(
    params.spotPrice,
    parsed.strike,
    T,
    r,
    sigma,
    parsed.optionType,
  );

  return {
    delta: bs.greeks.delta,
    gamma: bs.greeks.gamma,
    theta: bs.greeks.theta,
    vega: bs.greeks.vega,
    impliedVolatility: Number(sigma.toFixed(4)),
  };
}
