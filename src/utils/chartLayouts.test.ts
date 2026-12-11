import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CHART_LAYOUTS,
  GABZ_SUPERTREND_LAYOUT_ID,
  CHART_LAYOUTS_STORAGE_KEY,
  ACTIVE_CHART_LAYOUT_STORAGE_KEY,
  loadChartLayouts,
  saveChartLayout,
  deleteChartLayout,
  getActiveChartLayoutId,
  setActiveChartLayoutId,
} from './chartLayouts.ts';
import { loadAllIndicators } from './indicatorLibrary.ts';
import { executePineScriptIndicator } from './pineScriptExecutor.ts';
import type { Candle } from './trullasStrategy.ts';

function makeLocalStorageMock() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, String(v)),
    removeItem: (k: string) => store.delete(k),
    clear: () => store.clear(),
  };
}

function makeCandles(count = 240): Candle[] {
  const start = Date.UTC(2025, 0, 1);
  return Array.from({ length: count }, (_, i) => {
    const base = 100 + Math.sin(i / 11) * 14 + i * 0.14;
    return {
      timestamp: start + i * 86_400_000,
      dateStr: new Date(start + i * 86_400_000).toISOString().slice(0, 10),
      open: Number((base - 0.6).toFixed(2)),
      high: Number((base + 2.1 + (i % 5 === 0 ? 1.3 : 0)).toFixed(2)),
      low: Number((base - 1.9 - (i % 7 === 0 ? 1.2 : 0)).toFixed(2)),
      close: Number((base + (i % 3 === 0 ? 0.9 : -0.7)).toFixed(2)),
      volume: 1_000_000 + (i % 11 === 0 ? 3_200_000 : (i * 17331) % 550_000),
    };
  });
}

describe('chartLayouts & Gabz_Supertrend integration', () => {
  beforeEach(() => {
    const mockStorage = makeLocalStorageMock();
    (globalThis as any).window = { localStorage: mockStorage };
    (globalThis as any).localStorage = mockStorage;
  });

  it('seeds Gabz_Supertrend preset with SuperTrend v12 PRO and ST Flow', () => {
    const layouts = loadChartLayouts();
    const gabz = layouts.find((l) => l.name === 'Gabz_Supertrend');
    assert.ok(gabz, 'Gabz_Supertrend preset must exist in saved layouts');
    assert.equal(gabz.id, GABZ_SUPERTREND_LAYOUT_ID);
    assert.deepEqual(gabz.activeIndicatorIds, ['supertrend-v12-pro', 'st-flow']);
    assert.equal(getActiveChartLayoutId(), GABZ_SUPERTREND_LAYOUT_ID);
  });

  it('merges Gabz_Supertrend if user already had older layouts stored', () => {
    localStorage.setItem(
      CHART_LAYOUTS_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'my-old-layout',
          name: 'Old Setup',
          activeIndicatorIds: ['matrix-ai-pro'],
          hiddenIndicatorIds: [],
          candleStyle: 'candles',
          scaleMode: 'linear',
          autoScale: true,
          showLuxAlgoNWE: true,
          showVolumeProfile: false,
          showInstitutionalZones: false,
          updatedAt: 1000,
        },
      ])
    );

    const layouts = loadChartLayouts();
    const legacyMigrated = layouts.find((l) => l.id === 'my-old-layout');
    assert.ok(legacyMigrated);
    assert.equal(legacyMigrated.density, 'standard', 'Legacy layout without density must migrate to standard');
    assert.ok(layouts.some((l) => l.id === GABZ_SUPERTREND_LAYOUT_ID));
  });

  it('saves, updates, and deletes custom layouts while protecting built-in presets', () => {
    const { layouts, savedLayout } = saveChartLayout({
      name: 'Swing Momentum',
      activeIndicatorIds: ['supertrend-v12-pro', 'st-flow', 'matrix-ai-pro'],
      hiddenIndicatorIds: [],
      candleStyle: 'heikin-ashi',
      scaleMode: 'logarithmic',
      autoScale: true,
      showLuxAlgoNWE: false,
      showVolumeProfile: true,
      showInstitutionalZones: false,
      density: 'analysis',
    });
    assert.ok(layouts.some((l) => l.id === savedLayout.id && l.name === 'Swing Momentum'));
    assert.equal(savedLayout.density, 'analysis');
    assert.equal(loadChartLayouts().find((l) => l.id === savedLayout.id)?.density, 'analysis');
    assert.equal(localStorage.getItem(ACTIVE_CHART_LAYOUT_STORAGE_KEY), savedLayout.id);

    // Built-in preset cannot be deleted
    const afterPresetDelete = deleteChartLayout(GABZ_SUPERTREND_LAYOUT_ID);
    assert.ok(afterPresetDelete.some((l) => l.id === GABZ_SUPERTREND_LAYOUT_ID));

    // Custom layout deletes cleanly and resets active layout
    const afterCustomDelete = deleteChartLayout(savedLayout.id);
    assert.equal(afterCustomDelete.some((l) => l.id === savedLayout.id), false);
    assert.equal(afterCustomDelete.length, DEFAULT_CHART_LAYOUTS.length);
    setActiveChartLayoutId(GABZ_SUPERTREND_LAYOUT_ID);
    assert.equal(getActiveChartLayoutId(), GABZ_SUPERTREND_LAYOUT_ID);
  });

  it('executes both SuperTrend v12 PRO and ST Flow from indicatorLibrary with full features', async () => {
    const all = loadAllIndicators();
    const stV12 = all.find((i) => i.id === 'supertrend-v12-pro');
    const stFlow = all.find((i) => i.id === 'st-flow');
    assert.ok(stV12 && stV12.overlay === true);
    assert.ok(stFlow && stFlow.overlay === false);

    const candles = makeCandles(240);
    const resV12 = await executePineScriptIndicator(stV12, candles, { symbol: 'SPY', timeframe: '1d' });
    assert.equal(resV12.ok, true, `SuperTrend v12 PRO failed: ${resV12.error}`);
    assert.equal(resV12.overlay, true);
    assert.ok(resV12.plots.length >= 6, 'Should render Cloud Top/Bot + EMA20/50/200 + SMA200 + VWAP');
    assert.ok(resV12.fills.length >= 1, 'Should include SuperTrend cloud fill');
    assert.ok(resV12.tables.length === 2, 'Should include Dashboard and Legend Strip tables');

    const resFlow = await executePineScriptIndicator(stFlow, candles, { symbol: 'SPY', timeframe: '1d' });
    assert.equal(resFlow.ok, true, `ST Flow failed: ${resFlow.error}`);
    assert.equal(resFlow.overlay, false);
    assert.equal(resFlow.plots.length, 5, 'Should include ST Flow + 1D/2D/1W/1M strip plots');
    const strips = resFlow.plots.filter((p) => p.name.endsWith('strip'));
    assert.equal(strips.length, 4);
    assert.ok(strips.every((s) => typeof s.histbase === 'number' && s.histbase < -100));
    assert.equal(resFlow.hlines.length, 3);
    assert.equal(resFlow.labels.length, 4);
    assert.equal(resFlow.tables.length, 2);
  });
});
