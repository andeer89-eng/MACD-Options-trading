/**
 * Diagnostic parity report between Hikyuu's native daily indicators and the
 * Stock Bot's existing Trullas indicator implementation.
 *
 * This reports drift only. It never approves/promotes a strategy or changes
 * execution decisions.
 */
import {
  calculateIndicators,
  type Candle,
} from '../../src/utils/trullasStrategy.ts';
import { normalizeHikyuuBars, type HikyuuBar } from './hikyuuStockResearch.ts';

type NativeIndicatorRow = Record<string, unknown>;

export interface HikyuuParityMetric {
  observations: number;
  meanAbsoluteError: number | null;
  rootMeanSquaredError: number | null;
  maxAbsoluteError: number | null;
  methodComparable: boolean;
  methodNote?: string;
}

export interface HikyuuIndicatorParityReport {
  schemaVersion: 1;
  symbol: string;
  timeframe: '1d';
  referenceEngine: 'stockbot-trullas-v1';
  candidateEngine: 'hikyuu';
  diagnosticOnly: true;
  promotionEligible: false;
  warmupBars: number;
  inputBars: number;
  matchedRows: number;
  missingRows: number;
  metrics: {
    ema12: HikyuuParityMetric;
    ema26: HikyuuParityMetric;
    macdLine: HikyuuParityMetric;
    macdSignal: HikyuuParityMetric;
    macdHistogram: HikyuuParityMetric;
    rsi14: HikyuuParityMetric;
    atr14: HikyuuParityMetric;
  };
  notes: string[];
}

function marketDate(timestampMs: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestampMs));
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function finiteField(row: NativeIndicatorRow, field: string): number | null {
  const value = row[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function summarize(errors: number[], methodComparable = true, methodNote?: string): HikyuuParityMetric {
  if (errors.length === 0) {
    return {
      observations: 0,
      meanAbsoluteError: null,
      rootMeanSquaredError: null,
      maxAbsoluteError: null,
      methodComparable,
      ...(methodNote ? { methodNote } : {}),
    };
  }
  const absolute = errors.map(Math.abs);
  return {
    observations: errors.length,
    meanAbsoluteError: absolute.reduce((sum, value) => sum + value, 0) / absolute.length,
    rootMeanSquaredError: Math.sqrt(errors.reduce((sum, value) => sum + value * value, 0) / errors.length),
    maxAbsoluteError: Math.max(...absolute),
    methodComparable,
    ...(methodNote ? { methodNote } : {}),
  };
}

/**
 * Aligns Hikyuu daily indicator rows to the same Alpaca OHLCV bars used by the
 * Stock Bot, then reports post-warm-up drift. MACD result mapping follows the
 * Hikyuu contract: result(0)=BAR, result(1)=DIFF, result(2)=DEA.
 */
export function compareHikyuuIndicators(input: {
  symbol: string;
  bars: unknown;
  indicatorRows: unknown;
  warmupBars?: number;
}): HikyuuIndicatorParityReport {
  const symbol = String(input.symbol ?? '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(symbol)) {
    throw new Error('HIKYUU_PARITY_INVALID_SYMBOL');
  }
  const bars = normalizeHikyuuBars(input.bars);
  const warmupBars = input.warmupBars ?? 35;
  if (!Number.isSafeInteger(warmupBars) || warmupBars < 0 || warmupBars >= bars.length) {
    throw new Error('HIKYUU_PARITY_INVALID_WARMUP');
  }
  if (!Array.isArray(input.indicatorRows)) {
    throw new Error('HIKYUU_PARITY_INVALID_INDICATOR_ROWS');
  }

  const candles: Candle[] = bars.map((bar: HikyuuBar) => ({
    timestamp: bar.timestampMs,
    dateStr: marketDate(bar.timestampMs),
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
  }));
  const botPoints = calculateIndicators(candles);
  const barIndexes = new Map<string, number>();
  candles.forEach((candle, index) => {
    if (barIndexes.has(candle.dateStr)) throw new Error('HIKYUU_PARITY_DUPLICATE_BAR_DATE');
    barIndexes.set(candle.dateStr, index);
  });

  const nativeByDate = new Map<string, NativeIndicatorRow>();
  for (const raw of input.indicatorRows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('HIKYUU_PARITY_INVALID_INDICATOR_ROW');
    }
    const row = raw as NativeIndicatorRow;
    if (row.symbol !== symbol || typeof row.datetime !== 'string') {
      throw new Error('HIKYUU_PARITY_FOREIGN_SYMBOL_OR_INVALID_DATE');
    }
    const date = row.datetime.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !barIndexes.has(date) || nativeByDate.has(date)) {
      throw new Error('HIKYUU_PARITY_UNALIGNED_OR_DUPLICATE_DATE');
    }
    nativeByDate.set(date, row);
  }

  const errors = {
    ema12: [] as number[],
    ema26: [] as number[],
    macdLine: [] as number[],
    macdSignal: [] as number[],
    macdHistogram: [] as number[],
    rsi14: [] as number[],
    atr14: [] as number[],
  };
  let matchedRows = 0;
  let postWarmupRows = 0;

  candles.forEach((candle, index) => {
    const row = nativeByDate.get(candle.dateStr);
    if (!row) return;
    matchedRows++;
    if (index < warmupBars) return;
    postWarmupRows++;
    const bot = botPoints[index];
    const pairs: Array<[keyof typeof errors, number, number | null]> = [
      ['ema12', bot.ema12, finiteField(row, 'ema12_value0')],
      ['ema26', bot.ema26, finiteField(row, 'ema26_value0')],
      ['macdLine', bot.macd, finiteField(row, 'macd_value1')],
      ['macdSignal', bot.signal, finiteField(row, 'macd_value2')],
      ['macdHistogram', bot.histogram, finiteField(row, 'macd_value0')],
      ['rsi14', bot.rsi, finiteField(row, 'rsi14_value0')],
      ['atr14', bot.atr ?? 0, finiteField(row, 'atr_sma14_value0')],
    ];
    for (const [key, reference, candidate] of pairs) {
      if (candidate !== null) errors[key].push(candidate - reference);
    }
  });

  return {
    schemaVersion: 1,
    symbol,
    timeframe: '1d',
    referenceEngine: 'stockbot-trullas-v1',
    candidateEngine: 'hikyuu',
    diagnosticOnly: true,
    promotionEligible: false,
    warmupBars,
    inputBars: bars.length,
    matchedRows,
    missingRows: bars.length - matchedRows,
    metrics: {
      ema12: summarize(errors.ema12, false, 'EMA initialization differs; compare only after a stable warm-up.'),
      ema26: summarize(errors.ema26, false, 'EMA initialization differs; compare only after a stable warm-up.'),
      macdLine: summarize(errors.macdLine, false, 'MACD inherits each engine EMA initialization convention.'),
      macdSignal: summarize(errors.macdSignal, false, 'MACD signal inherits each engine EMA initialization convention.'),
      macdHistogram: summarize(errors.macdHistogram, false, 'MACD histogram inherits each engine EMA initialization convention.'),
      rsi14: summarize(errors.rsi14, false, 'RSI smoothing and initialization must be verified before strict parity.'),
      atr14: summarize(errors.atr14, false, 'Hikyuu ATR is SMA(TR); Stock Bot ATR uses Wilder smoothing.'),
    },
    notes: [
      `Warm-up excluded from metric aggregation: first ${warmupBars} bars.`,
      `Rows after warm-up available for comparison: ${postWarmupRows}.`,
      'Metrics are descriptive drift, not pass/fail thresholds or strategy-promotion evidence.',
      'Hikyuu MACD mapping: value0=BAR, value1=DIFF, value2=DEA.',
      'Hikyuu ATR(14) uses simple moving average of true range; Stock Bot calculateATR uses Wilder smoothing.',
    ],
  };
}
