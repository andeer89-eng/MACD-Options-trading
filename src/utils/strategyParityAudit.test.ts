import assert from 'node:assert/strict';
import test from 'node:test';
import { runBacktestShadowParityAudit } from './strategyParityAudit.ts';
import type { Candle } from './trullasStrategy.ts';

function generateSyntheticDailyCandles(
  count: number,
  startMs = Date.parse('2025-01-02T21:00:00.000Z'),
  basePrice = 180,
): Candle[] {
  const out: Candle[] = [];
  let price = basePrice;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.28) * 3.2 + Math.cos(i * 0.13) * 1.8;
    const open = Number(Math.max(10, price).toFixed(2));
    const close = Number(Math.max(10, price + wave * 0.45 + 0.18).toFixed(2));
    const high = Number((Math.max(open, close) + 1.4).toFixed(2));
    const low = Number((Math.min(open, close) - 1.3).toFixed(2));
    const ts = startMs + i * 86_400_000;
    out.push({
      timestamp: ts,
      dateStr: new Date(ts).toISOString().slice(0, 10),
      open,
      high,
      low,
      close,
      volume: 1_500_000 + (i % 7) * 120_000,
    });
    price = close;
  }
  return out;
}

test('runBacktestShadowParityAudit achieves 100% parity and anti-look-ahead invariance over synthetic history', () => {
  const aapl = generateSyntheticDailyCandles(160, Date.parse('2025-01-02T21:00:00.000Z'), 190);
  const msft = generateSyntheticDailyCandles(160, Date.parse('2025-01-02T21:00:00.000Z'), 410);
  const spy = generateSyntheticDailyCandles(160, Date.parse('2025-01-02T21:00:00.000Z'), 520);

  const report = runBacktestShadowParityAudit({
    seriesBySymbol: [
      { symbol: 'AAPL', sector: 'Information Technology', candles: aapl },
      { symbol: 'MSFT', sector: 'Information Technology', candles: msft },
    ],
    macroInputs: { spyCandles: spy },
    warmupBars: 60,
    sampleStep: 10,
    maxObservationsPerSymbol: 10,
    minimumRequiredSamples: 10,
  });

  assert.equal(report.parityStatus, 'PASS');
  assert.equal(report.sampleCount, 20);
  assert.equal(report.exactMatchCount, 20);
  assert.equal(report.parityAgreementPct, 100);
  assert.equal(report.lookAheadInvariantRatePct, 100);
  assert.equal(report.macroMatchRatePct, 100);
  assert.equal(report.ml4tMatchRatePct, 100);
  assert.equal(report.meanAbsScoreDrift, 0);
  assert.equal(report.maxAbsScoreDrift, 0);
  assert.ok(report.wilson95Ci !== null && report.wilson95Ci.upperPct === 100);
});

test('runBacktestShadowParityAudit reports INSUFFICIENT_SAMPLE when fewer than minimumRequiredSamples checkpoints exist', () => {
  const shortCandles = generateSyntheticDailyCandles(70);
  const report = runBacktestShadowParityAudit({
    seriesBySymbol: [{ symbol: 'AAPL', candles: shortCandles }],
    warmupBars: 60,
    sampleStep: 5,
    minimumRequiredSamples: 10,
  });

  assert.equal(report.parityStatus, 'INSUFFICIENT_SAMPLE');
  assert.ok(report.sampleCount < 10);
});
