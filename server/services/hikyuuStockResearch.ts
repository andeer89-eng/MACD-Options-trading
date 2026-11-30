/**
 * Read-only Hikyuu research boundary for the Stock Trading Bot.
 * This module never creates broker orders or mutates portfolio state.
 */
export interface HikyuuBar {
  timestampMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}
export interface HikyuuResearchSignal {
  symbol: string;
  timeframe: string;
  timestampMs: number;
  direction: 'LONG' | 'SHORT' | 'FLAT';
  strategy: string;
  score?: number;
  parameters: Record<string, number | string | boolean>;
}
export interface HikyuuResearchEnvelope {
  schemaVersion: 1;
  engine: 'HIKYUU';
  engineVersion: string;
  datasetDigest: string;
  generatedAtMs: number;
  signals: HikyuuResearchSignal[];
  metrics?: { sharpe?: number; maxDrawdownPct?: number; profitFactor?: number };
}
const SYMBOL_RE = /^[A-Z][A-Z0-9.\\-]{0,9}$/;

export function normalizeHikyuuBars(input: unknown): HikyuuBar[] {
  if (!Array.isArray(input) || input.length < 2) throw new Error('HIKYUU_INSUFFICIENT_BARS');
  const result: HikyuuBar[] = [];
  let previous = -Infinity;
  for (const raw of input) {
    const timestampMs = Number(raw?.timestampMs);
    const open = Number(raw?.open), high = Number(raw?.high);
    const low = Number(raw?.low), close = Number(raw?.close), volume = Number(raw?.volume);
    if (!Number.isSafeInteger(timestampMs) || timestampMs <= previous ||
        ![open, high, low, close, volume].every(Number.isFinite) ||
        open <= 0 || high <= 0 || low <= 0 || close <= 0 || volume < 0 ||
        high < Math.max(open, close, low) || low > Math.min(open, close, high)) {
      throw new Error('HIKYUU_INVALID_OR_NON_MONOTONIC_BAR');
    }
    result.push({ timestampMs, open, high, low, close, volume });
    previous = timestampMs;
  }
  return result;
}

/** Strictly chronological folds. Test windows are never used to fit parameters. */
export function buildWalkForwardFolds(input: {
  barCount: number; trainBars: number; testBars: number; stepBars?: number;
}) {
  const { barCount, trainBars, testBars } = input;
  const stepBars = input.stepBars ?? testBars;
  if (![barCount, trainBars, testBars, stepBars].every(Number.isSafeInteger) ||
      trainBars < 2 || testBars < 1 || stepBars < 1 || barCount < trainBars + testBars) {
    throw new Error('HIKYUU_INVALID_WALK_FORWARD_WINDOW');
  }
  const folds: Array<{ trainStart: number; trainEndExclusive: number; testStart: number; testEndExclusive: number }> = [];
  for (let testStart = trainBars; testStart + testBars <= barCount; testStart += stepBars) {
    folds.push({
      trainStart: 0,
      trainEndExclusive: testStart,
      testStart,
      testEndExclusive: testStart + testBars,
    });
  }
  return folds;
}

export function validateHikyuuEnvelope(input: unknown, expected: {
  symbol: string; timeframe: string; datasetDigest: string; asOfMs: number;
}): HikyuuResearchEnvelope {
  const value = input as HikyuuResearchEnvelope;
  if (!value || value.schemaVersion !== 1 || value.engine !== 'HIKYUU' ||
      typeof value.engineVersion !== 'string' || !value.engineVersion.trim() ||
      value.datasetDigest !== expected.datasetDigest ||
      !Number.isSafeInteger(value.generatedAtMs) || value.generatedAtMs > expected.asOfMs ||
      !Array.isArray(value.signals)) {
    throw new Error('HIKYUU_INVALID_RESEARCH_ENVELOPE');
  }
  for (const signal of value.signals) {
    if (!signal || signal.symbol !== expected.symbol || !SYMBOL_RE.test(signal.symbol) ||
        signal.timeframe !== expected.timeframe ||
        !Number.isSafeInteger(signal.timestampMs) || signal.timestampMs > expected.asOfMs ||
        !['LONG', 'SHORT', 'FLAT'].includes(signal.direction) ||
        typeof signal.strategy !== 'string' || !signal.strategy.trim() ||
        !signal.parameters || typeof signal.parameters !== 'object' || Array.isArray(signal.parameters)) {
      throw new Error('HIKYUU_INVALID_OR_LOOKAHEAD_SIGNAL');
    }
    if (signal.score !== undefined && (!Number.isFinite(signal.score) || signal.score < 0 || signal.score > 100)) {
      throw new Error('HIKYUU_INVALID_SIGNAL_SCORE');
    }
  }
  return value;
}

/** Calculates out-of-sample metrics from a chronological equity series. */
export function calculateResearchMetrics(equity: number[], periodsPerYear = 252) {
  if (!Array.isArray(equity) || equity.length < 2 ||
      !Number.isFinite(periodsPerYear) || periodsPerYear <= 0 ||
      equity.some((v) => !Number.isFinite(v) || v <= 0)) {
    throw new Error('HIKYUU_INVALID_EQUITY_SERIES');
  }
  const returns = equity.slice(1).map((value, i) => value / equity[i] - 1);
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length;
  const std = Math.sqrt(variance);
  let peak = equity[0], maxDrawdownPct = 0;
  for (const value of equity) {
    peak = Math.max(peak, value);
    maxDrawdownPct = Math.max(maxDrawdownPct, (peak - value) / peak * 100);
  }
  const gains = returns.filter((v) => v > 0).reduce((a, b) => a + b, 0);
  const losses = -returns.filter((v) => v < 0).reduce((a, b) => a + b, 0);
  return {
    sharpe: std === 0 ? 0 : mean / std * Math.sqrt(periodsPerYear),
    maxDrawdownPct,
    profitFactor: losses === 0 ? (gains > 0 ? null : 0) : gains / losses,
    totalReturnPct: (equity[equity.length - 1] / equity[0] - 1) * 100,
    observations: returns.length,
  };
}
