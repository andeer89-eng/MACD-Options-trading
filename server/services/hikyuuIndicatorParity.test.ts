import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateIndicators, type Candle } from '../../src/utils/trullasStrategy.ts';
import { compareHikyuuIndicators, computeHikyuuResearchDatasetDigest } from './hikyuuIndicatorParity.ts';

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

function buildParityFixture(count = 45) {
  const bars = [];
  const candles: Candle[] = [];
  const first = new Date('2026-01-02T05:00:00.000Z').getTime();
  let index = 0;
  let day = first;
  while (index < count) {
    const weekday = new Date(day).getUTCDay();
    if (weekday !== 0 && weekday !== 6) {
      const close = 100 + index * 0.2 + Math.sin(index / 3) * 1.5;
      const open = close - 0.15;
      const bar = {
        timestampMs: day,
        open,
        high: Math.max(open, close) + 0.6,
        low: Math.min(open, close) - 0.6,
        close,
        volume: 100_000 + index * 10,
      };
      bars.push(bar);
      candles.push({
        timestamp: day,
        dateStr: marketDate(day),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
      });
      index++;
    }
    day += 86_400_000;
  }
  const points = calculateIndicators(candles);
  const indicatorRows = points.map((point) => ({
    datetime: `${point.candle.dateStr}T00:00:00`,
    symbol: 'SPY',
    ema12_value0: point.ema12,
    ema26_value0: point.ema26,
    macd_value0: point.histogram,
    macd_value1: point.macd,
    macd_value2: point.signal,
    rsi14_value0: point.rsi,
    atr_sma14_value0: point.atr,
  }));
  const engineOutput = {
    engine: 'hikyuu',
    engineVersion: '3.0.0',
    symbol: 'SPY',
    timeframe: '1d',
    researchOnly: true,
    datasetDigest: '',
    source: {
      provider: 'alpaca',
      mode: 'PAPER',
      timeframe: '1Day',
      feed: 'iex',
      adjustment: 'all',
      timezone: 'UTC',
      complete: true,
      start: '2026-01-01T00:00:00Z',
      end: '2026-03-10T00:00:00Z',
      fetchedAt: '2026-03-10T12:00:00Z',
      amountSemantics: 'zero_placeholder_not_supplied_by_daily_bars_adapter',
    },
    bars: bars.length,
    indicatorRows,
  };
  engineOutput.datasetDigest = computeHikyuuResearchDatasetDigest({ symbol: 'SPY', bars, source: engineOutput.source });
  return { bars, engineOutput };
}

describe('Hikyuu indicator parity diagnostics', () => {

  it('matches the Python bridge canonical digest golden vector', () => {
    const bars = [
      { timestampMs: 1767330000000, open: 10.1, high: 11.3, low: 9.5, close: 10.7, volume: 100 },
      { timestampMs: 1767589200000, open: 10.7, high: 12.0, low: 10.1, close: 11.8, volume: 150 },
    ];
    const source = {
      provider: 'alpaca',
      mode: 'PAPER',
      timeframe: '1Day',
      feed: 'iex',
      adjustment: 'all',
      timezone: 'UTC',
      start: '2026-01-01T00:00:00Z',
      end: '2026-01-06T00:00:00Z',
      fetchedAt: '2026-01-06T12:00:00Z',
      complete: true,
      amountSemantics: 'zero_placeholder_not_supplied_by_daily_bars_adapter',
    };
    assert.equal(
      computeHikyuuResearchDatasetDigest({ symbol: 'SPY', bars, source }),
      '3652114d2104380bbbc063a4bcef7aaf64fc72fe4a468cdfc2092fb90abcec39',
    );
  });


  it('aligns daily rows by New York session date and reports indicator drift', () => {
    const fixture = buildParityFixture();
    const report = compareHikyuuIndicators({
      symbol: 'SPY',
      bars: fixture.bars,
      engineOutput: fixture.engineOutput,
      warmupBars: 35,
    });
    assert.equal(report.matchedRows, fixture.bars.length);
    assert.equal(report.missingRows, 0);
    assert.equal(report.metrics.ema12.observations, 10);
    assert.equal(report.metrics.ema12.meanAbsoluteError, 0);
    assert.equal(report.metrics.macdHistogram.maxAbsoluteError, 0);
    assert.equal(report.metrics.atr14.methodComparable, false);
    assert.equal(report.datasetDigest, fixture.engineOutput.datasetDigest);
    assert.equal(report.diagnosticOnly, true);
    assert.equal(report.promotionEligible, false);
  });

  it('rejects foreign, duplicate, and unaligned native rows', () => {
    const fixture = buildParityFixture(40);
    const engine = fixture.engineOutput;
    assert.throws(() => compareHikyuuIndicators({
      symbol: 'SPY',
      bars: fixture.bars,
      engineOutput: { ...engine, indicatorRows: [{ ...engine.indicatorRows[0], symbol: 'QQQ' }] },
      warmupBars: 5,
    }), /FOREIGN_SYMBOL/);
    assert.throws(() => compareHikyuuIndicators({
      symbol: 'SPY',
      bars: fixture.bars,
      engineOutput: { ...engine, indicatorRows: [engine.indicatorRows[0], engine.indicatorRows[0]] },
      warmupBars: 5,
    }), /UNALIGNED_OR_DUPLICATE_DATE/);
    assert.throws(() => compareHikyuuIndicators({
      symbol: 'SPY',
      bars: fixture.bars,
      engineOutput: { ...engine, indicatorRows: [{ ...engine.indicatorRows[0], datetime: '2025-01-01T00:00:00' }] },
      warmupBars: 5,
    }), /UNALIGNED_OR_DUPLICATE_DATE/);
    assert.throws(() => compareHikyuuIndicators({
      symbol: 'SPY',
      bars: fixture.bars,
      engineOutput: { ...engine, datasetDigest: 'a'.repeat(64) },
      warmupBars: 5,
    }), /DATASET_DIGEST_MISMATCH/);
  });

  it('validates warm-up size, source metadata, and input shape', () => {
    const fixture = buildParityFixture(40);
    const engine = fixture.engineOutput;
    assert.throws(() => compareHikyuuIndicators({
      symbol: 'SPY', bars: fixture.bars, engineOutput: engine, warmupBars: 40,
    }), /INVALID_WARMUP/);
    assert.throws(() => compareHikyuuIndicators({
      symbol: 'SPY', bars: fixture.bars, engineOutput: { ...engine, source: { ...engine.source, feed: 'sip' } },
    }), /INVALID_ENGINE_PROVENANCE/);
    assert.throws(() => compareHikyuuIndicators({
      symbol: 'SPY', bars: fixture.bars, engineOutput: null,
    }), /INVALID_ENGINE_OUTPUT/);
    assert.throws(() => compareHikyuuIndicators({
      symbol: 'SPY', bars: fixture.bars, engineOutput: { ...engine, bars: 39 },
    }), /BAR_COUNT_MISMATCH/);
  });
});
