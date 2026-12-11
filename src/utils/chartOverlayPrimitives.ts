import type { IChartApi, ISeriesApi } from 'lightweight-charts';

/**
 * Shared canvas overlay primitives & coordinate bridges for OrderFlowOverlay and
 * QuantumMarketXrayOverlay, keeping DPR scaling, Pane 0 bounds clipping, meter bars,
 * price formatting, and pill labels consistent across indicator layers.
 */

export type OverlayHudKind = 'ofs' | 'qmx';

export function resolveVisibleHudDock(params: {
  ofsHudEnabled: boolean;
  qmxHudEnabled: boolean;
  preferredHud: OverlayHudKind;
  isExpanded: boolean;
}): {
  showSwitcher: boolean;
  renderOfsHud: boolean;
  renderQmxHud: boolean;
} {
  const { ofsHudEnabled, qmxHudEnabled, preferredHud, isExpanded } = params;
  if (!ofsHudEnabled && !qmxHudEnabled) {
    return { showSwitcher: false, renderOfsHud: false, renderQmxHud: false };
  }
  if (ofsHudEnabled && !qmxHudEnabled) {
    return { showSwitcher: false, renderOfsHud: true, renderQmxHud: false };
  }
  if (!ofsHudEnabled && qmxHudEnabled) {
    return { showSwitcher: false, renderOfsHud: false, renderQmxHud: true };
  }
  // Both enabled: dock a compact single tabbed HUD in standard view to avoid crushing the price chart;
  // in expanded fullscreen where width is abundant, allow tabbed switching without crowding either.
  void isExpanded;
  return {
    showSwitcher: true,
    renderOfsHud: preferredHud === 'ofs',
    renderQmxHud: preferredHud === 'qmx',
  };
}

export function buildMeterBlocks(
  pct: number,
  count: number = 10
): { filled: string; empty: string } {
  const safeCount = Math.max(1, Math.floor(count));
  const safePct = Number.isFinite(pct) ? pct : 0;
  const clamped = Math.max(0, Math.min(100, safePct));
  const filledCount = Math.round((clamped / 100) * safeCount);
  return {
    filled: '█'.repeat(filledCount),
    empty: '░'.repeat(Math.max(0, safeCount - filledCount)),
  };
}

export function formatOverlayPrice(
  value: number | null | undefined,
  subDollarDecimals: number = 4
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (Math.abs(value) >= 10) return value.toFixed(2);
  return value.toFixed(subDollarDecimals);
}

export function drawOverlayPill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  textColor: string,
  bgColor: string = 'rgba(11, 15, 28, 0.90)',
  borderColor?: string,
  align: 'left' | 'center' | 'right' = 'center',
  fontSize: number = 10,
  padY: number = 4
): void {
  ctx.save();
  ctx.font = `700 ${fontSize}px "JetBrains Mono", ui-monospace, monospace`;
  const lines = text.split('\n');
  const lineH = fontSize + 3;
  const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width));
  const padX = 6;
  const w = maxW + padX * 2;
  const h = lines.length * lineH + padY * 2 - 2;

  let leftX = x - w / 2;
  if (align === 'left') leftX = x;
  else if (align === 'right') leftX = x - w;

  const topY = y - h / 2;

  ctx.fillStyle = bgColor;
  ctx.beginPath();
  ctx.roundRect(leftX, topY, w, h, 4);
  ctx.fill();

  if (borderColor) {
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  ctx.fillStyle = textColor;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';
  lines.forEach((line, idx) => {
    ctx.fillText(line, leftX + w / 2, topY + padY + idx * lineH);
  });
  ctx.restore();
}

export function syncCanvasToContainer(
  canvas: HTMLCanvasElement,
  container: HTMLElement,
  dpr: number = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
): { width: number; height: number; ctx: CanvasRenderingContext2D } | null {
  const width = container.clientWidth;
  const height = container.clientHeight;
  if (width <= 0 || height <= 0) return null;

  const targetW = Math.floor(width * dpr);
  const targetH = Math.floor(height * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { width, height, ctx };
}

export type ChartDensityMode = 'minimal' | 'standard' | 'analysis';

export interface OverlayRect {
  leftX: number;
  topY: number;
  width: number;
  height: number;
}

export interface PaneRect {
  index: number;
  top: number;
  height: number;
  width: number;
}

export function getPrimaryPaneHeight(
  chart: IChartApi,
  totalHeight: number,
  fallbackRatio: number = 0.65
): number {
  try {
    const size = chart.paneSize?.(0);
    if (size && size.height > 40) {
      return Math.floor(size.height);
    }
    const panes = chart.panes?.();
    if (panes && panes.length > 0) {
      const el = panes[0].getHTMLElement?.();
      if (el && el.clientHeight > 40) {
        return el.clientHeight;
      }
    }
  } catch {
    // Fallback if chart panes are mid-teardown
  }
  return Math.round(totalHeight * fallbackRatio);
}

export function getPrimaryPaneBounds(
  chart: IChartApi,
  totalWidth: number,
  totalHeight: number,
  fallbackRatio: number = 0.65
): { plotWidth: number; paneHeight: number } {
  try {
    const size = chart.paneSize?.(0);
    if (size && size.width > 60 && size.height > 40) {
      return {
        plotWidth: Math.floor(size.width),
        paneHeight: Math.floor(size.height),
      };
    }
  } catch {
    // Fallback if chart panes are mid-teardown
  }
  return {
    plotWidth: Math.max(100, Math.floor(totalWidth - 58)),
    paneHeight: getPrimaryPaneHeight(chart, totalHeight, fallbackRatio),
  };
}

export function getAllPaneBounds(
  chart: IChartApi,
  totalWidth: number,
  totalHeight: number
): PaneRect[] {
  const result: PaneRect[] = [];
  try {
    const panes = chart.panes?.() ?? [];
    let runningTop = 0;
    for (let i = 0; i < panes.length; i++) {
      const pSize = chart.paneSize?.(i);
      const pEl = panes[i]?.getHTMLElement?.();
      const h =
        pSize && pSize.height > 4
          ? Math.floor(pSize.height)
          : pEl && pEl.clientHeight > 4
            ? Math.floor(pEl.clientHeight)
            : 0;
      const w =
        pSize && pSize.width > 40
          ? Math.floor(pSize.width)
          : pEl && pEl.clientWidth > 40
            ? Math.floor(pEl.clientWidth)
            : Math.max(100, Math.floor(totalWidth - 58));
      const elTop = pEl?.offsetTop;
      const top = typeof elTop === 'number' && elTop > 0 ? elTop : runningTop;
      if (h > 0 && top < totalHeight) {
        result.push({ index: i, top, height: h, width: w });
      }
      runningTop = top + h + 1;
    }
  } catch {
    // Fallback below if chart is mid-teardown
  }
  return result;
}

export interface PillPlacementRect {
  leftX: number;
  centerY: number;
  topY: number;
  width: number;
  height: number;
}

export interface PillCollisionPlacer {
  tryPlace: (params: {
    x: number;
    y: number;
    width: number;
    height: number;
    align?: 'left' | 'center' | 'right';
    nudgeOffsets?: number[];
  }) => { leftX: number; centerY: number } | null;
  reserveRect: (rect: OverlayRect) => void;
  getPlacedRects: () => readonly PillPlacementRect[];
}

interface FrameRegistryEntry {
  frameKey: number;
  placed: PillPlacementRect[];
  reservedKeys: Set<string>;
}

const chartFrameRegistries = new WeakMap<object, FrameRegistryEntry>();

export function createPillCollisionPlacer(bounds: {
  plotWidth: number;
  paneHeight: number;
  topMargin?: number;
  bottomMargin?: number;
  padding?: number;
  reservedRects?: OverlayRect[];
  sharedFrame?: { keyObject: object | null; frameKey: number } | null;
}): PillCollisionPlacer {
  const {
    plotWidth,
    paneHeight,
    topMargin = 10,
    bottomMargin = 6,
    padding = 4,
    reservedRects = [],
    sharedFrame = null,
  } = bounds;

  let placed: PillPlacementRect[] = [];
  let reservedKeys: Set<string> | null = null;

  if (sharedFrame?.keyObject) {
    let entry = chartFrameRegistries.get(sharedFrame.keyObject);
    if (!entry || entry.frameKey !== sharedFrame.frameKey) {
      entry = {
        frameKey: sharedFrame.frameKey,
        placed: [],
        reservedKeys: new Set<string>(),
      };
      chartFrameRegistries.set(sharedFrame.keyObject, entry);
    }
    placed = entry.placed;
    reservedKeys = entry.reservedKeys;
  }

  const reserveRect = (rect: OverlayRect) => {
    if (rect.width <= 0 || rect.height <= 0) return;
    const key = `${Math.round(rect.leftX)}:${Math.round(rect.topY)}:${Math.round(rect.width)}:${Math.round(rect.height)}`;
    if (reservedKeys) {
      if (reservedKeys.has(key)) return;
      reservedKeys.add(key);
    }
    placed.push({
      leftX: rect.leftX,
      topY: rect.topY,
      centerY: rect.topY + rect.height / 2,
      width: rect.width,
      height: rect.height,
    });
  };

  for (const r of reservedRects) {
    reserveRect(r);
  }

  return {
    reserveRect,
    getPlacedRects: () => placed,
    tryPlace({
      x,
      y,
      width,
      height,
      align = 'center',
      nudgeOffsets = [0, -20, 20, -40, 40],
    }) {
      if (plotWidth < width + 8 || paneHeight < topMargin + bottomMargin + height) {
        return null;
      }

      let rawLeftX = x - width / 2;
      if (align === 'left') rawLeftX = x;
      else if (align === 'right') rawLeftX = x - width;

      const leftX = Math.max(4, Math.min(plotWidth - width - 4, rawLeftX));

      for (const offset of nudgeOffsets) {
        const centerY = y + offset;
        const topY = centerY - height / 2;
        const bottomY = topY + height;

        if (topY < topMargin || bottomY > paneHeight - bottomMargin) {
          continue;
        }

        const collides = placed.some((p) => {
          const horizOverlap =
            leftX < p.leftX + p.width + padding &&
            leftX + width + padding > p.leftX;
          const vertOverlap =
            topY < p.topY + p.height + padding &&
            bottomY + padding > p.topY;
          return horizOverlap && vertOverlap;
        });

        if (!collides) {
          placed.push({ leftX, centerY, topY, width, height });
          return { leftX, centerY };
        }
      }

      return null;
    },
  };
}

export function filterSignalItemsByDensity<T>(
  items: T[],
  density: ChartDensityMode,
  getPriority: (item: T, index: number) => number,
  maxStandardCount: number = 10
): T[] {
  if (density === 'minimal') return [];
  if (density === 'analysis' || items.length <= maxStandardCount) return items;
  return items
    .map((item, index) => ({ item, index, score: getPriority(item, index) }))
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, maxStandardCount)
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.item);
}

export function estimateOverlayPillSize(
  ctx: CanvasRenderingContext2D,
  text: string,
  fontSize: number = 10,
  padY: number = 4
): { width: number; height: number } {
  ctx.save();
  ctx.font = `700 ${fontSize}px "JetBrains Mono", ui-monospace, monospace`;
  const lines = text.split('\n');
  const lineH = fontSize + 3;
  const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width));
  ctx.restore();
  return {
    width: Math.ceil(maxW + 12),
    height: Math.ceil(lines.length * lineH + padY * 2 - 2),
  };
}

export type QmxOverlayLabelKind = 'zone' | 'sweep' | 'exhaustion' | 'vacuum' | 'trap';

export function compactQmxOverlayLabel(
  kind: QmxOverlayLabelKind,
  rawLabel: string
): string {
  const clean = rawLabel.trim();
  const numMatch = clean.match(/(\d+(?:\.\d+)?)\s*$/);
  const score = numMatch ? numMatch[1] : '';

  if (kind === 'zone') {
    const prefix = /^SSL/i.test(clean) ? 'SSL' : 'BSL';
    return score ? `${prefix} · ${score}` : prefix;
  }

  if (kind === 'sweep') {
    const arrow = /Bull/i.test(clean) ? '▲' : '▼';
    return score ? `SWEEP ${arrow} ${score}` : `SWEEP ${arrow}`;
  }

  if (kind === 'exhaustion') {
    const arrow = /Bear/i.test(clean) ? '▼' : '▲';
    const parts = clean.split('·');
    const scorePart = parts.length > 1 ? parts[parts.length - 1].trim() : score;
    return scorePart ? `EXH ${arrow} ${scorePart}` : `EXH ${arrow}`;
  }

  if (kind === 'vacuum') {
    const arrow = clean.includes('▼') || /Bear/i.test(clean) ? '▼' : '▲';
    const state = /FILLED/i.test(clean)
      ? 'FILLED'
      : /PART/i.test(clean)
        ? 'PART'
        : 'OPEN';
    return `VAC ${arrow} ${state}`;
  }

  if (kind === 'trap') {
    const arrow = /Bull/i.test(clean) ? '▲' : '▼';
    return score ? `TRAP ${arrow} ${score}` : `TRAP ${arrow}`;
  }

  return clean;
}

export interface ChartCoordBridge {
  timeToX: (unixSec: number) => number | null;
  priceToY: (price: number) => number | null;
}

export function createChartCoordBridge(
  chart: IChartApi,
  mainSeries: ISeriesApi<any>
): ChartCoordBridge {
  const ts = chart.timeScale();
  return {
    timeToX: (unixSec: number): number | null => {
      try {
        const x = ts.timeToCoordinate(unixSec as any);
        return typeof x === 'number' && Number.isFinite(x) ? x : null;
      } catch {
        return null;
      }
    },
    priceToY: (price: number): number | null => {
      try {
        const y = mainSeries.priceToCoordinate(price);
        return typeof y === 'number' && Number.isFinite(y) ? y : null;
      } catch {
        return null;
      }
    },
  };
}

export interface SetupPriceLineLabels {
  trigger: string;
  tp1: string;
  tp2: string;
  stopLoss: string;
}

export function resolveSetupPriceLineLabels(params: {
  triggerPrice: number;
  tp1: number;
  tp2: number;
  stopLoss: number;
  compact: boolean;
}): SetupPriceLineLabels {
  const { triggerPrice, tp1, tp2, stopLoss, compact } = params;
  if (compact) {
    return {
      trigger: 'TRG 23.6%',
      tp1: 'TP1 38.2%',
      tp2: 'TP2 61.8%',
      stopLoss: 'SL',
    };
  }
  return {
    trigger: `TRIGGER 23.6% ($${triggerPrice.toFixed(2)})`,
    tp1: `TP1 38.2% ($${tp1.toFixed(2)})`,
    tp2: `TP2 GOLDEN 61.8% ($${tp2.toFixed(2)})`,
    stopLoss: `STOP LOSS ($${stopLoss.toFixed(2)})`,
  };
}

export function resolveFibPriceLineLabel(
  name: string,
  price: number,
  compact: boolean
): string {
  if (compact) {
    return name.replace('Golden Pocket ', 'Fib ');
  }
  return `${name} ($${price.toFixed(2)})`;
}

export interface SuperTrendHudLayout {
  rightOffset: number;
  priceLabelLanePx: number;
  effectiveLabelWidth: number;
  hudWidthPx: number;
  showLegendCard: boolean;
}

export function resolveSuperTrendHudLayout(params: {
  totalWidth: number;
  plotWidth: number;
  paneHeight: number;
  reservePriceLabelLane: boolean;
  showTable: boolean;
  showLegend: boolean;
}): SuperTrendHudLayout {
  const {
    totalWidth,
    plotWidth,
    paneHeight,
    reservePriceLabelLane,
    showTable,
    showLegend,
  } = params;

  const hudWidthPx = 184;
  const axisWidth = Math.max(50, Math.round(totalWidth - plotWidth));
  const baseRightOffset = Math.max(58, axisWidth + 8);
  const priceLabelLanePx = reservePriceLabelLane && plotWidth >= 560 ? 96 : 0;
  const rightOffset = baseRightOffset + priceLabelLanePx;
  const hasHudCard = showTable || showLegend;
  const cardReserveWidth = hasHudCard ? hudWidthPx + 10 : 8;
  const effectiveLabelWidth = Math.max(
    120,
    plotWidth - cardReserveWidth - priceLabelLanePx
  );

  return {
    rightOffset,
    priceLabelLanePx,
    effectiveLabelWidth,
    hudWidthPx,
    showLegendCard: showLegend && paneHeight >= 470,
  };
}

export function getVisibleIndicatorIds(
  activeIds: string[],
  hiddenIds: string[]
): string[] {
  if (!hiddenIds || hiddenIds.length === 0) return activeIds;
  const hiddenSet = new Set(hiddenIds);
  return activeIds.filter((id) => !hiddenSet.has(id));
}

export function toggleHiddenIndicator(
  hiddenIds: string[],
  id: string
): string[] {
  if (hiddenIds.includes(id)) {
    return hiddenIds.filter((item) => item !== id);
  }
  return [...hiddenIds, id];
}

export function areAllIndicatorsHidden(
  activeIds: string[],
  hiddenIds: string[]
): boolean {
  if (activeIds.length === 0) return false;
  const hiddenSet = new Set(hiddenIds);
  return activeIds.every((id) => hiddenSet.has(id));
}

export function toggleAllIndicatorsVisibility(
  activeIds: string[],
  hiddenIds: string[]
): string[] {
  if (activeIds.length === 0) return hiddenIds;
  return areAllIndicatorsHidden(activeIds, hiddenIds)
    ? hiddenIds.filter((id) => !activeIds.includes(id))
    : Array.from(new Set([...hiddenIds, ...activeIds]));
}

export function resolveActiveIndicatorsVisibility(params: {
  activeCustomIds: string[];
  hiddenCustomIds: string[];
  showInstitutionalZones: boolean;
  isInstZonesHidden: boolean;
}): {
  hasAnyLayer: boolean;
  instZonesVisible: boolean;
  allHidden: boolean;
} {
  const { activeCustomIds, hiddenCustomIds, showInstitutionalZones, isInstZonesHidden } = params;
  const hasCustom = activeCustomIds.length > 0;
  const hasAnyLayer = hasCustom || showInstitutionalZones;
  const customAllHidden = !hasCustom || areAllIndicatorsHidden(activeCustomIds, hiddenCustomIds);
  const instZonesHiddenIfActive = !showInstitutionalZones || isInstZonesHidden;
  return {
    hasAnyLayer,
    instZonesVisible: showInstitutionalZones && !isInstZonesHidden,
    allHidden: hasAnyLayer && customAllHidden && instZonesHiddenIfActive,
  };
}

