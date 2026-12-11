import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPineInputOverrides,
  parsePineInputs,
} from './pineInputSettings.ts';
import {
  SUPERTREND_V12_PRO_PINE_V6,
  ST_FLOW_PINE_V6,
} from './gabzSupertrendScripts.ts';
import { executePineScriptIndicator } from './pineScriptExecutor.ts';
import type { Candle } from './trullasStrategy.ts';

function makeCandles(count = 230): Candle[] {
  const start = Date.UTC(2025, 0, 1);
  return Array.from({ length: count }, (_, i) => {
    const base = 150 + Math.sin(i / 10) * 18 + i * 0.12;
    return {
      timestamp: start + i * 86_400_000,
      dateStr: new Date(start + i * 86_400_000).toISOString().slice(0, 10),
      open: Number((base - 0.8).toFixed(2)),
      high: Number((base + 2.4 + (i % 5 === 0 ? 1.5 : 0)).toFixed(2)),
      low: Number((base - 2.1 - (i % 7 === 0 ? 1.4 : 0)).toFixed(2)),
      close: Number((base + (i % 3 === 0 ? 1.1 : -0.9)).toFixed(2)),
      volume: 1_200_000 + (i % 9 === 0 ? 3_500_000 : (i * 15137) % 600_000),
    };
  });
}

describe('pineInputSettings parser & live overrides', () => {
  it('parses grouped bool, int, float inputs from SuperTrend v12 PRO and ST Flow', () => {
    const v12Inputs = parsePineInputs(SUPERTREND_V12_PRO_PINE_V6);
    assert.ok(v12Inputs.length >= 25, `Expected >= 25 inputs, got ${v12Inputs.length}`);

    const smaToggle = v12Inputs.find((i) => i.varName === 'showSma200');
    assert.ok(smaToggle);
    assert.equal(smaToggle.type, 'bool');
    assert.equal(smaToggle.defaultValue, true);
    assert.equal(smaToggle.group, 'Moving Averages');
    assert.equal(smaToggle.title, 'Show SMA 200 (orange)');

    const stFactor = v12Inputs.find((i) => i.varName === 'stFac');
    assert.ok(stFactor);
    assert.equal(stFactor.type, 'float');
    assert.equal(stFactor.defaultValue, 3.0);
    assert.equal(stFactor.group, 'SuperTrend Cloud');

    const tableToggle = v12Inputs.find((i) => i.varName === 'showTable');
    assert.ok(tableToggle);
    assert.equal(tableToggle.type, 'bool');
    assert.equal(tableToggle.defaultValue, true);
    assert.equal(tableToggle.group, 'Chart Visuals');

    const flowInputs = parsePineInputs(ST_FLOW_PINE_V6);
    assert.ok(flowInputs.length >= 10);
    const stripsToggle = flowInputs.find((i) => i.varName === 'showStrips');
    assert.ok(stripsToggle);
    assert.equal(stripsToggle.group, 'HTF Strips & Visuals');
    assert.equal(stripsToggle.defaultValue, true);
  });

  it('rewrites only targeted input defaults without mutating strings or comments', () => {
    const sample = `//@version=6
indicator("Demo", overlay=true)
// stFac = input.float(3.0, "Commented")
showA = input.bool(true, "Feature A")
stFac = input.float(3.0, "ST Factor", step = 0.1)
titleKeep = "showA = input.bool(true)"
`;
    const patched = applyPineInputOverrides(sample, {
      showA: false,
      stFac: 4.5,
    });
    assert.ok(patched.includes('showA = input.bool(false, "Feature A")'));
    assert.ok(patched.includes('stFac = input.float(4.5, "ST Factor", step = 0.1)'));
    assert.ok(patched.includes('// stFac = input.float(3.0, "Commented")'));
    assert.ok(patched.includes('titleKeep = "showA = input.bool(true)"'));
  });

  it('disabling SuperTrend v12 features via inputOverrides cleanly omits tables/fib/SR', async () => {
    const candles = makeCandles(230);
    const resDefault = await executePineScriptIndicator(
      { id: 'supertrend-v12-pro', name: 'SuperTrend v12 PRO', pineCode: SUPERTREND_V12_PRO_PINE_V6 },
      candles,
      { symbol: 'QQQ', timeframe: '1d' }
    );
    assert.equal(resDefault.ok, true);
    assert.equal(resDefault.tables.length, 2);

    const resMinimal = await executePineScriptIndicator(
      { id: 'supertrend-v12-pro', name: 'SuperTrend v12 PRO', pineCode: SUPERTREND_V12_PRO_PINE_V6 },
      candles,
      {
        symbol: 'QQQ',
        timeframe: '1d',
        inputOverrides: {
          showTable: false,
          showLegend: false,
          showSR: false,
          showFib: false,
          showGaps: false,
        },
      }
    );
    assert.equal(resMinimal.ok, true);
    assert.equal(resMinimal.tables.length, 0);
    assert.equal(resMinimal.boxes.length, 0);
  });
});
