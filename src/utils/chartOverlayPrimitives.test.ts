import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMeterBlocks,
  compactQmxOverlayLabel,
  createPillCollisionPlacer,
  filterSignalItemsByDensity,
  formatOverlayPrice,
  getAllPaneBounds,
  getPrimaryPaneBounds,
  resolveFibPriceLineLabel,
  resolveSetupPriceLineLabels,
  resolveSuperTrendHudLayout,
  resolveVisibleHudDock,
  getVisibleIndicatorIds,
  toggleHiddenIndicator,
  areAllIndicatorsHidden,
  toggleAllIndicatorsVisibility,
  resolveActiveIndicatorsVisibility,
} from './chartOverlayPrimitives.ts';

describe('chartOverlayPrimitives', () => {
  it('buildMeterBlocks clamps percentages and builds accurate unicode blocks', () => {
    assert.deepEqual(buildMeterBlocks(50, 10), {
      filled: '█████',
      empty: '░░░░░',
    });
    assert.deepEqual(buildMeterBlocks(150, 6), {
      filled: '██████',
      empty: '',
    });
    assert.deepEqual(buildMeterBlocks(-20, 6), {
      filled: '',
      empty: '░░░░░░',
    });
    assert.deepEqual(buildMeterBlocks(Number.NaN, 4), {
      filled: '',
      empty: '░░░░',
    });
  });

  it('formatOverlayPrice formats large and small instruments cleanly', () => {
    assert.equal(formatOverlayPrice(null), '—');
    assert.equal(formatOverlayPrice(Number.NaN), '—');
    assert.equal(formatOverlayPrice(351.9123), '351.91');
    assert.equal(formatOverlayPrice(1234.567), '1234.57');
    assert.equal(formatOverlayPrice(0.45123, 4), '0.4512');
    assert.equal(formatOverlayPrice(0.45123, 3), '0.451');
  });

  it('resolveVisibleHudDock switches seamlessly when one or both HUDs are enabled', () => {
    assert.deepEqual(
      resolveVisibleHudDock({
        ofsHudEnabled: false,
        qmxHudEnabled: false,
        preferredHud: 'ofs',
        isExpanded: false,
      }),
      { showSwitcher: false, renderOfsHud: false, renderQmxHud: false }
    );

    assert.deepEqual(
      resolveVisibleHudDock({
        ofsHudEnabled: true,
        qmxHudEnabled: false,
        preferredHud: 'qmx',
        isExpanded: false,
      }),
      { showSwitcher: false, renderOfsHud: true, renderQmxHud: false }
    );

    assert.deepEqual(
      resolveVisibleHudDock({
        ofsHudEnabled: true,
        qmxHudEnabled: true,
        preferredHud: 'qmx',
        isExpanded: false,
      }),
      { showSwitcher: true, renderOfsHud: false, renderQmxHud: true }
    );
  });

  it('createPillCollisionPlacer nudges overlapping pills and rejects crowded duplicates', () => {
    const placer = createPillCollisionPlacer({
      plotWidth: 600,
      paneHeight: 400,
      topMargin: 28,
      bottomMargin: 8,
    });

    const first = placer.tryPlace({
      x: 300,
      y: 200,
      width: 90,
      height: 18,
      align: 'center',
      nudgeOffsets: [0, -22, 22],
    });
    assert.ok(first, 'first pill should be placed');
    assert.equal(first.centerY, 200);

    // Second pill at identical position should nudge vertically instead of overlapping
    const second = placer.tryPlace({
      x: 300,
      y: 200,
      width: 90,
      height: 18,
      align: 'center',
      nudgeOffsets: [0, -22, 22],
    });
    assert.ok(second, 'second pill should nudge to non-overlapping slot');
    assert.equal(second.centerY, 178);

    // Third pill at same position takes +22 downward slot
    const third = placer.tryPlace({
      x: 300,
      y: 200,
      width: 90,
      height: 18,
      align: 'center',
      nudgeOffsets: [0, -22, 22],
    });
    assert.ok(third, 'third pill should take downward slot');
    assert.equal(third.centerY, 222);

    // Fourth pill has no free slot left -> returns null cleanly
    const fourth = placer.tryPlace({
      x: 300,
      y: 200,
      width: 90,
      height: 18,
      align: 'center',
      nudgeOffsets: [0, -22, 22],
    });
    assert.equal(fourth, null);

    // Clamp right-edge pill inside plotWidth
    const edgePill = placer.tryPlace({
      x: 598,
      y: 120,
      width: 80,
      height: 18,
      align: 'center',
      nudgeOffsets: [0],
    });
    assert.ok(edgePill);
    assert.ok(edgePill.leftX + 80 <= 600);
  });

  it('sharedFrame coordinates pill collision across multiple layers and resets on new frameKey', () => {
    const sharedChart = { id: 'mock-chart' };
    const layerA = createPillCollisionPlacer({
      plotWidth: 800,
      paneHeight: 500,
      sharedFrame: { keyObject: sharedChart, frameKey: 1 },
      reservedRects: [{ leftX: 8, topY: 8, width: 240, height: 86 }],
    });

    // Attempting to place directly inside legend reserved zone must fail or nudge out
    const legendCollide = layerA.tryPlace({
      x: 20,
      y: 30,
      width: 90,
      height: 18,
      align: 'left',
      nudgeOffsets: [0],
    });
    assert.equal(legendCollide, null, 'reserved top-left legend zone must reject overlapping pills');

    // Place a pill in layer A at (400, 200)
    const p1 = layerA.tryPlace({
      x: 400,
      y: 200,
      width: 100,
      height: 20,
      align: 'center',
      nudgeOffsets: [0, -26, 26],
    });
    assert.ok(p1);
    assert.equal(p1.centerY, 200);

    // Layer B with same chart & same frameKey=1 sees layer A's pill and nudges away
    const layerB = createPillCollisionPlacer({
      plotWidth: 800,
      paneHeight: 500,
      sharedFrame: { keyObject: sharedChart, frameKey: 1 },
    });
    const p2 = layerB.tryPlace({
      x: 400,
      y: 200,
      width: 100,
      height: 20,
      align: 'center',
      nudgeOffsets: [0, -26, 26],
    });
    assert.ok(p2);
    assert.equal(p2.centerY, 174);

    // Layer C on frameKey=2 starts fresh and can reclaim (400, 200)
    const layerNextFrame = createPillCollisionPlacer({
      plotWidth: 800,
      paneHeight: 500,
      sharedFrame: { keyObject: sharedChart, frameKey: 2 },
    });
    const p3 = layerNextFrame.tryPlace({
      x: 400,
      y: 200,
      width: 100,
      height: 20,
      align: 'center',
      nudgeOffsets: [0, -26, 26],
    });
    assert.ok(p3);
    assert.equal(p3.centerY, 200);
  });

  it('200-pill randomized stress test produces zero pairwise overlap across placed rects', () => {
    const placer = createPillCollisionPlacer({
      plotWidth: 960,
      paneHeight: 520,
      topMargin: 12,
      bottomMargin: 8,
      padding: 4,
      reservedRects: [{ leftX: 8, topY: 8, width: 260, height: 92 }],
    });

    // Deterministic LCG PRNG
    let seed = 421337;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (let i = 0; i < 200; i++) {
      placer.tryPlace({
        x: Math.round(nextRand() * 940),
        y: 20 + Math.round(nextRand() * 480),
        width: 50 + Math.round(nextRand() * 70),
        height: 16 + Math.round(nextRand() * 8),
        align: i % 2 === 0 ? 'center' : 'left',
        nudgeOffsets: [0, -22, 22, -44, 44, -66, 66],
      });
    }

    const rects = placer.getPlacedRects();
    assert.ok(rects.length > 10, 'should have placed pills plus reserved rect');

    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        const horiz = a.leftX < b.leftX + b.width && a.leftX + a.width > b.leftX;
        const vert = a.topY < b.topY + b.height && a.topY + a.height > b.topY;
        assert.equal(
          horiz && vert,
          false,
          `Rect ${i} (${JSON.stringify(a)}) overlaps Rect ${j} (${JSON.stringify(b)})`
        );
      }
    }
  });

  it('getPrimaryPaneBounds & getAllPaneBounds read multi-pane geometry accurately', () => {
    const fakeChart = {
      paneSize: (idx?: number) => {
        if (idx === 0) return { width: 740, height: 390 };
        if (idx === 1) return { width: 740, height: 80 };
        if (idx === 2) return { width: 740, height: 80 };
        return { width: 740, height: 110 };
      },
      panes: () => [{}, {}, {}, {}],
    } as any;

    assert.deepEqual(getPrimaryPaneBounds(fakeChart, 800, 680), {
      plotWidth: 740,
      paneHeight: 390,
    });

    const panes = getAllPaneBounds(fakeChart, 800, 680);
    assert.equal(panes.length, 4);
    assert.deepEqual(panes[0], { index: 0, top: 0, height: 390, width: 740 });
    assert.deepEqual(panes[1], { index: 1, top: 391, height: 80, width: 740 });
    assert.deepEqual(panes[2], { index: 2, top: 472, height: 80, width: 740 });
    assert.deepEqual(panes[3], { index: 3, top: 553, height: 110, width: 740 });
  });

  it('filterSignalItemsByDensity filters minimal/standard/analysis properly while preserving order', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({ id: i, score: i * 10 }));
    assert.deepEqual(
      filterSignalItemsByDensity(items, 'minimal', (x) => x.score, 3),
      []
    );
    assert.deepEqual(
      filterSignalItemsByDensity(items, 'analysis', (x) => x.score, 3),
      items
    );
    const std = filterSignalItemsByDensity(items, 'standard', (x) => x.score, 3);
    assert.deepEqual(
      std.map((x) => x.id),
      [3, 4, 5]
    );
  });

  it('compactQmxOverlayLabel shortens verbose TradingView pill strings without losing key values', () => {
    assert.equal(compactQmxOverlayLabel('zone', 'BSL Zone Strength: 54'), 'BSL · 54');
    assert.equal(compactQmxOverlayLabel('zone', 'SSL Zone Strength: 52'), 'SSL · 52');
    assert.equal(compactQmxOverlayLabel('sweep', 'Bearish Sweep SQ: 71'), 'SWEEP ▼ 71');
    assert.equal(compactQmxOverlayLabel('sweep', 'Bullish Sweep SQ: 64'), 'SWEEP ▲ 64');
    assert.equal(compactQmxOverlayLabel('exhaustion', 'Exhaustion Cloud - Early Bullish Exh · 49'), 'EXH ▲ 49');
    assert.equal(compactQmxOverlayLabel('vacuum', 'VACUUM ▲ FILLED ✓ Entry 345.79 → Exit 346.46'), 'VAC ▲ FILLED');
    assert.equal(compactQmxOverlayLabel('vacuum', 'VACUUM ▼ OPEN Gap 350.00–353.00'), 'VAC ▼ OPEN');
  });

  it('resolveSetupPriceLineLabels and resolveFibPriceLineLabel compact titles when right HUD is active', () => {
    assert.deepEqual(
      resolveSetupPriceLineLabels({
        triggerPrice: 310.5,
        tp1: 325.25,
        tp2: 348.75,
        stopLoss: 295.0,
        compact: true,
      }),
      {
        trigger: 'TRG 23.6%',
        tp1: 'TP1 38.2%',
        tp2: 'TP2 61.8%',
        stopLoss: 'SL',
      }
    );

    assert.deepEqual(
      resolveSetupPriceLineLabels({
        triggerPrice: 310.5,
        tp1: 325.25,
        tp2: 348.75,
        stopLoss: 295.0,
        compact: false,
      }),
      {
        trigger: 'TRIGGER 23.6% ($310.50)',
        tp1: 'TP1 38.2% ($325.25)',
        tp2: 'TP2 GOLDEN 61.8% ($348.75)',
        stopLoss: 'STOP LOSS ($295.00)',
      }
    );

    assert.equal(resolveFibPriceLineLabel('Golden Pocket 61.8%', 335.7, true), 'Fib 61.8%');
    assert.equal(resolveFibPriceLineLabel('Fib 78.6%', 348.2, true), 'Fib 78.6%');
    assert.equal(resolveFibPriceLineLabel('Golden Pocket 61.8%', 335.7, false), 'Golden Pocket 61.8% ($335.70)');
  });

  it('resolveSuperTrendHudLayout clears right-edge price-line lane when setup/fib labels are active', () => {
    const standard = resolveSuperTrendHudLayout({
      totalWidth: 1100,
      plotWidth: 1036,
      paneHeight: 480,
      reservePriceLabelLane: false,
      showTable: true,
      showLegend: true,
    });
    assert.equal(standard.priceLabelLanePx, 0);
    assert.equal(standard.rightOffset, 72);
    assert.equal(standard.effectiveLabelWidth, 842);

    const withSetupLines = resolveSuperTrendHudLayout({
      totalWidth: 1100,
      plotWidth: 1036,
      paneHeight: 480,
      reservePriceLabelLane: true,
      showTable: true,
      showLegend: true,
    });
    assert.equal(withSetupLines.priceLabelLanePx, 96);
    assert.equal(withSetupLines.rightOffset, 168);
    assert.ok(withSetupLines.effectiveLabelWidth < 1036 - 96 - 184);

    // Narrow mobile viewport degrades gracefully without pushing HUD off-screen
    const narrow = resolveSuperTrendHudLayout({
      totalWidth: 370,
      plotWidth: 310,
      paneHeight: 340,
      reservePriceLabelLane: true,
      showTable: true,
      showLegend: false,
    });
    assert.equal(narrow.priceLabelLanePx, 0);
    assert.equal(narrow.rightOffset, 68);

    // Prevent Signals legend card from clipping below Pane 0 when height < 470px
    const compactPane = resolveSuperTrendHudLayout({
      totalWidth: 1100,
      plotWidth: 1036,
      paneHeight: 380,
      reservePriceLabelLane: false,
      showTable: true,
      showLegend: true,
    });
    assert.equal(standard.showLegendCard, true);
    assert.equal(compactPane.showLegendCard, false);
  });

  it('indicator visibility helpers hide and restore indicators without deleting active list', () => {
    const active = ['supertrend-v9-pro', 'matrix-ai-pro'];
    assert.deepEqual(getVisibleIndicatorIds(active, []), active);
    assert.equal(areAllIndicatorsHidden(active, []), false);

    // Hide single indicator
    const hiddenOne = toggleHiddenIndicator([], 'supertrend-v9-pro');
    assert.deepEqual(hiddenOne, ['supertrend-v9-pro']);
    assert.deepEqual(getVisibleIndicatorIds(active, hiddenOne), ['matrix-ai-pro']);
    assert.equal(areAllIndicatorsHidden(active, hiddenOne), false);

    // Toggle all hidden for clean chart, then restore all
    const hiddenAll = toggleAllIndicatorsVisibility(active, hiddenOne);
    assert.equal(areAllIndicatorsHidden(active, hiddenAll), true);
    assert.deepEqual(getVisibleIndicatorIds(active, hiddenAll), []);

    const restoredAll = toggleAllIndicatorsVisibility(active, hiddenAll);
    assert.equal(areAllIndicatorsHidden(active, restoredAll), false);
    assert.deepEqual(getVisibleIndicatorIds(active, restoredAll), active);

    // Un-hide single indicator
    assert.deepEqual(toggleHiddenIndicator(hiddenOne, 'supertrend-v9-pro'), []);
  });

  it('resolveActiveIndicatorsVisibility keeps Inst Buy Zone visible when custom indicators are individually hidden', () => {
    // Only 1 custom indicator active + Inst Zones active; hiding the custom indicator must NOT hide Inst Zones
    const res1 = resolveActiveIndicatorsVisibility({
      activeCustomIds: ['supertrend-v9-pro'],
      hiddenCustomIds: ['supertrend-v9-pro'],
      showInstitutionalZones: true,
      isInstZonesHidden: false,
    });
    assert.equal(res1.hasAnyLayer, true);
    assert.equal(res1.instZonesVisible, true);
    assert.equal(res1.allHidden, false);

    // Hiding Inst Zones alone leaves allHidden false if SuperTrend is still visible
    const res2 = resolveActiveIndicatorsVisibility({
      activeCustomIds: ['supertrend-v9-pro'],
      hiddenCustomIds: [],
      showInstitutionalZones: true,
      isInstZonesHidden: true,
    });
    assert.equal(res2.instZonesVisible, false);
    assert.equal(res2.allHidden, false);

    // Hiding BOTH switches allHidden to true (Clean Chart -> Show All)
    const res3 = resolveActiveIndicatorsVisibility({
      activeCustomIds: ['supertrend-v9-pro'],
      hiddenCustomIds: ['supertrend-v9-pro'],
      showInstitutionalZones: true,
      isInstZonesHidden: true,
    });
    assert.equal(res3.instZonesVisible, false);
    assert.equal(res3.allHidden, true);
  });
});
