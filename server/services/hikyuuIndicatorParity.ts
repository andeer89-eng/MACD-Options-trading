/**
 * Diagnostic parity report between Hikyuu's native daily indicators and the
 * Stock Bot's existing Trullas indicator implementation.
 *
 * It reports drift only. It never approves/promotes a strategy or changes
 * execution decisions.
 */
import { createHash } from 'node:crypto';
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
  methodNote: string;
}

export interface HikyuuIndicatorParityReport {
  schemaVersion: 1;
  symbol: string;
  timeframe: '1d';
  hikyuuVersion: string;
  datasetDigest: string;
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
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(timestampMs));
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
  if (timestampMs % 1000 !== 0 || part('hour') !== '00' || part('minute') !== '00' || part('second') !== '00') {
    throw new Error('HIKYUU_PARITY_NON_DAILY_BAR_TIMESTAMP');
  }
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Must match tools/hikyuu/bridge.py research_dataset_digest byte-for-byte. */
export function computeHikyuuResearchDatasetDigest(input: {
  symbol: string;
  bars: unknown;
  source: Record<string, unknown>;
}): string {
  const symbol = input.symbol.trim().toUpperCase();
  const bars = normalizeHikyuuBars(input.bars);
  const source = input.source;
  const stringKeys = [
    'provider', 'mode', 'timeframe', 'feed', 'adjustment', 'timezone',
    'start', 'end', 'fetchedAt', 'amountSemantics',
  ];
  if (source.complete !== true || stringKeys.some((key) =>
    typeof source[key] !== 'string' || !(source[key] as string).length
  )) {
    throw new Error('HIKYUU_PARITY_INVALID_DIGEST_PROVENANCE');
  }
  const header = [
    'HIKYUU_ALPACA_DAILY_BARS_V1',
    symbol,
    source.provider,
    source.mode,
    source.timeframe,
    source.feed,
    source.adjustment,
    source.timezone,
    source.start,
    source.end,
    source.fetchedAt,
    'true',
    source.amountSemantics,
  ].join('|');
  const lines = [
    header,
    ...bars.map((bar) => [
      String(bar.timestampMs),
      bar.open.toFixed(12),
      bar.high.toFixed(12),
      bar.low.toFixed(12),
      bar.close.toFixed(12),
      bar.volume.toFixed(12),
    ].join('|')),
  ];
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

function finiteField(row: NativeIndicatorRow, field: string): number | null {
  const value = row[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function summarize(errors: number[], methodNote: string): HikyuuParityMetric {
  if (errors.length === 0) {
    return {
      observations: 0,
      meanAbsoluteError: null,
      rootMeanSquaredError: null,
      maxAbsoluteError: null,
      methodComparable: false,
      methodNote,
    };
  }
  const absolute = errors.map(Math.abs);
  return {
    observations: errors.length,
    meanAbsoluteError: absolute.reduce((sum, value) => sum + value, 0) / absolute.length,
    rootMeanSquaredError: Math.sqrt(errors.reduce((sum, value) => sum + value * value, 0) / errors.length),
    maxAbsoluteError: Math.max(...absolute),
    methodComparable: false,
    methodNote,
  };
}

function validateEngineOutput(value: unknown, symbol: string): {
  engineVersion: string;
  datasetDigest: string;
  rows: unknown[];
  source: Record<string, unknown>;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('HIKYUU_PARITY_INVALID_ENGINE_OUTPUT');
  }
  const output = value as Record<string, unknown>;
  const source = output.source as Record<string, unknown> | null;
  if (output.engine !== 'hikyuu' || output.symbol !== symbol || output.timeframe !== '1d' ||
      output.researchOnly !== true ||
      typeof output.engineVersion !== 'string' || !output.engineVersion.trim() ||
      typeof output.datasetDigest !== 'string' || !/^[a-f0-9]{64}$/i.test(output.datasetDigest) ||
      !source || source.provider !== 'alpaca' || source.mode !== 'PAPER' ||
      source.timeframe !== '1Day' || source.feed !== 'iex' || source.adjustment !== 'all' ||
      source.timezone !== 'UTC' || source.complete !== true ||
      typeof source.start !== 'string' || typeof source.end !== 'string' ||
      typeof source.fetchedAt !== 'string' ||
      typeof source.amountSemantics !== 'string' ||
      !Array.isArray(output.indicatorRows)) {
    throw new Error('HIKYUU_PARITY_INVALID_ENGINE_PROVENANCE');
  }
  return {
    engineVersion: output.engineVersion,
    datasetDigest: output.datasetDigest,
    rows: output.indicatorRows,
    source,
  };
}

/**
 * Aligns Hikyuu daily indicator rows to the same Alpaca OHLCV bars used by the
 * Stock Bot, then reports post-warm-up drift. MACD result mapping follows
 * Hikyuu's documented contract: result(0)=BAR, result(1)=DIFF, result(2)=DEA.
 */
export function compareHikyuuIndicators(input: {
  symbol: string;
  bars: unknown;
  engineOutput: unknown;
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
  const engine = validateEngineOutput(input.engineOutput, symbol);
  const outputBars = (input.engineOutput as Record<string, unknown>).bars;
  if (outputBars !== bars.length) throw new Error('HIKYUU_PARITY_DATASET_BAR_COUNT_MISMATCH');
  const expectedDigest = computeHikyuuResearchDatasetDigest({ symbol, bars, source: engine.source });
  if (expectedDigest !== engine.datasetDigest) throw new Error('HIKYUU_PARITY_DATASET_DIGEST_MISMATCH');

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
  for (const raw of engine.rows) {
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
    hikyuuVersion: engine.engineVersion,
    datasetDigest: engine.datasetDigest,
    referenceEngine: 'stockbot-trullas-v1',
    candidateEngine: 'hikyuu',
    diagnosticOnly: true,
    promotionEligible: false,
    warmupBars,
    inputBars: bars.length,
    matchedRows,
    missingRows: bars.length - matchedRows,
    metrics: {
      ema12: summarize(errors.ema12, 'EMA initialization differs; compare only after a stable warm-up.'),
      ema26: summarize(errors.ema26, 'EMA initialization differs; compare only after a stable warm-up.'),
      macdLine: summarize(errors.macdLine, 'MACD inherits each engine EMA initialization convention.'),
      macdSignal: summarize(errors.macdSignal, 'MACD signal inherits each engine EMA initialization convention.'),
      macdHistogram: summarize(errors.macdHistogram, 'MACD histogram inherits each engine EMA initialization convention.'),
      rsi14: summarize(errors.rsi14, 'RSI smoothing and initialization must be verified before strict parity.'),
      atr14: summarize(errors.atr14, 'Hikyuu ATR is SMA(TR); Stock Bot ATR uses Wilder smoothing.'),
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
