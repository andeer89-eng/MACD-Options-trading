import { readFile } from 'node:fs/promises';
import { compareHikyuuIndicators } from '../../server/services/hikyuuIndicatorParity.ts';

interface Fixture {
  symbol: string;
  bars: Array<{
    timestampMs: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>;
  engineOutput: unknown;
}

const fixturePath = process.argv[2];
if (!fixturePath) throw new Error('Expected path to native Hikyuu fixture JSON.');

const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as Fixture;
const report = compareHikyuuIndicators({
  symbol: fixture.symbol,
  bars: fixture.bars,
  engineOutput: fixture.engineOutput,
  warmupBars: 100,
});

if (report.inputBars !== 160 || report.matchedRows !== 160 || report.missingRows !== 0) {
  throw new Error('HIKYUU_NATIVE_PARITY_DATE_ALIGNMENT_FAILED');
}
for (const [name, metric] of Object.entries(report.metrics)) {
  if (metric.observations < 50 || metric.meanAbsoluteError === null ||
      metric.rootMeanSquaredError === null || metric.maxAbsoluteError === null) {
    throw new Error(`HIKYUU_NATIVE_PARITY_METRIC_MISSING: ${name}`);
  }
}
if (report.promotionEligible !== false || report.diagnosticOnly !== true) {
  throw new Error('HIKYUU_NATIVE_PARITY_SAFETY_CONTRACT_FAILED');
}

console.log(JSON.stringify({
  status: 'DIAGNOSTIC_PARITY_COMPLETED',
  symbol: report.symbol,
  bars: report.inputBars,
  matchedRows: report.matchedRows,
  warmupBars: report.warmupBars,
  hikyuuVersion: report.hikyuuVersion,
  datasetDigest: report.datasetDigest,
  metrics: report.metrics,
  notes: report.notes,
}, null, 2));
