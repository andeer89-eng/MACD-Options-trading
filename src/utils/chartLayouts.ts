import type { ChartDensityMode } from './chartOverlayPrimitives';

export type ChartCandleStyle = 'candles' | 'heikin-ashi' | 'hollow' | 'line' | 'area';
export type ChartScaleMode = 'linear' | 'logarithmic' | 'percentage';

export interface SavedChartLayout {
  id: string;
  name: string;
  activeIndicatorIds: string[];
  hiddenIndicatorIds: string[];
  candleStyle: ChartCandleStyle;
  scaleMode: ChartScaleMode;
  autoScale: boolean;
  showLuxAlgoNWE: boolean;
  showVolumeProfile: boolean;
  showInstitutionalZones: boolean;
  density?: ChartDensityMode;
  showMacdPane?: boolean;
  showRsiPane?: boolean;
  showSubPane?: boolean;
  showFloatingHud?: boolean;
  timeframe?: string;
  chartRange?: string;
  isBuiltIn?: boolean;
  updatedAt: number;
}

export const CHART_LAYOUTS_STORAGE_KEY = 'stageledger_chart_layouts_v1';
export const ACTIVE_CHART_LAYOUT_STORAGE_KEY = 'stageledger_active_chart_layout_v1';
export const GABZ_SUPERTREND_LAYOUT_ID = 'gabz-supertrend';

export const DEFAULT_CHART_LAYOUTS: SavedChartLayout[] = [
  {
    id: GABZ_SUPERTREND_LAYOUT_ID,
    name: 'Gabz_Supertrend',
    activeIndicatorIds: ['supertrend-v12-pro', 'st-flow'],
    hiddenIndicatorIds: [],
    candleStyle: 'candles',
    scaleMode: 'linear',
    autoScale: true,
    showLuxAlgoNWE: false,
    showVolumeProfile: false,
    showInstitutionalZones: false,
    density: 'standard',
    showMacdPane: false,
    showRsiPane: false,
    showSubPane: true,
    showFloatingHud: true,
    isBuiltIn: true,
    updatedAt: 1765440000000,
  },
  {
    id: 'classic-4-pillars',
    name: 'Classic 4-Pillars + ST v10.1',
    activeIndicatorIds: ['supertrend-v9-pro', 'matrix-ai-pro'],
    hiddenIndicatorIds: [],
    candleStyle: 'candles',
    scaleMode: 'linear',
    autoScale: true,
    showLuxAlgoNWE: true,
    showVolumeProfile: true,
    showInstitutionalZones: true,
    density: 'standard',
    showMacdPane: true,
    showRsiPane: true,
    showSubPane: true,
    showFloatingHud: true,
    isBuiltIn: true,
    updatedAt: 1765430000000,
  },
];

function migrateLayout(layout: SavedChartLayout): { layout: SavedChartLayout; changed: boolean } {
  let changed = false;
  let next = layout;

  if (
    layout.density !== 'minimal' &&
    layout.density !== 'standard' &&
    layout.density !== 'analysis'
  ) {
    next = { ...next, density: 'standard' };
    changed = true;
  }

  if (layout.id === GABZ_SUPERTREND_LAYOUT_ID && layout.showMacdPane === undefined) {
    next = {
      ...next,
      showMacdPane: false,
      showRsiPane: false,
      showSubPane: true,
      showFloatingHud: true,
      showVolumeProfile: false,
    };
    changed = true;
  }

  return { layout: next, changed };
}

export function loadChartLayouts(): SavedChartLayout[] {
  if (typeof window === 'undefined') {
    return DEFAULT_CHART_LAYOUTS;
  }

  try {
    const raw = localStorage.getItem(CHART_LAYOUTS_STORAGE_KEY);
    if (!raw) {
      localStorage.setItem(CHART_LAYOUTS_STORAGE_KEY, JSON.stringify(DEFAULT_CHART_LAYOUTS));
      return DEFAULT_CHART_LAYOUTS;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      localStorage.setItem(CHART_LAYOUTS_STORAGE_KEY, JSON.stringify(DEFAULT_CHART_LAYOUTS));
      return DEFAULT_CHART_LAYOUTS;
    }

    let migratedAny = false;
    const migratedParsed = (parsed as SavedChartLayout[]).map((item) => {
      const m = migrateLayout(item);
      if (m.changed) migratedAny = true;
      return m.layout;
    });

    const existingIds = new Set(migratedParsed.map((l) => l?.id).filter(Boolean));
    const missing = DEFAULT_CHART_LAYOUTS.filter((d) => !existingIds.has(d.id));
    if (missing.length > 0 || migratedAny) {
      const merged = missing.length > 0 ? [...missing, ...migratedParsed] : migratedParsed;
      localStorage.setItem(CHART_LAYOUTS_STORAGE_KEY, JSON.stringify(merged));
      return merged;
    }
    return migratedParsed;
  } catch {
    return DEFAULT_CHART_LAYOUTS;
  }
}

export function getActiveChartLayoutId(): string {
  if (typeof window === 'undefined') return GABZ_SUPERTREND_LAYOUT_ID;
  try {
    const saved = localStorage.getItem(ACTIVE_CHART_LAYOUT_STORAGE_KEY);
    if (saved && saved.trim().length > 0) {
      return saved.trim();
    }
  } catch {
    // ignore storage errors
  }
  return GABZ_SUPERTREND_LAYOUT_ID;
}

export function setActiveChartLayoutId(id: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!id) {
      localStorage.removeItem(ACTIVE_CHART_LAYOUT_STORAGE_KEY);
    } else {
      localStorage.setItem(ACTIVE_CHART_LAYOUT_STORAGE_KEY, id);
    }
  } catch {
    // ignore storage errors
  }
}

export function slugifyLayoutName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `layout-${Date.now()}`;
}

export function saveChartLayout(
  input: Omit<SavedChartLayout, 'id' | 'updatedAt'> & { id?: string }
): { layouts: SavedChartLayout[]; savedLayout: SavedChartLayout } {
  const existing = loadChartLayouts();
  const cleanName = input.name.trim() || 'Custom Layout';
  const matchById = input.id ? existing.find((l) => l.id === input.id) : undefined;
  const matchByName = existing.find(
    (l) => l.name.trim().toLowerCase() === cleanName.toLowerCase()
  );
  const existingTarget = matchById ?? matchByName;

  const savedLayout: SavedChartLayout = {
    ...input,
    id: existingTarget?.id ?? input.id ?? `${slugifyLayoutName(cleanName)}-${Date.now().toString(36)}`,
    name: existingTarget?.isBuiltIn ? existingTarget.name : cleanName,
    activeIndicatorIds: [...input.activeIndicatorIds],
    hiddenIndicatorIds: [...input.hiddenIndicatorIds],
    isBuiltIn: existingTarget?.isBuiltIn ?? input.isBuiltIn ?? false,
    updatedAt: Date.now(),
  };

  const next = existingTarget
    ? existing.map((l) => (l.id === savedLayout.id ? savedLayout : l))
    : [...existing, savedLayout];

  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(CHART_LAYOUTS_STORAGE_KEY, JSON.stringify(next));
      localStorage.setItem(ACTIVE_CHART_LAYOUT_STORAGE_KEY, savedLayout.id);
    } catch {
      // ignore storage errors
    }
  }

  return { layouts: next, savedLayout };
}

export function deleteChartLayout(id: string): SavedChartLayout[] {
  const existing = loadChartLayouts();
  const target = existing.find((l) => l.id === id);
  if (!target || target.isBuiltIn) {
    return existing;
  }
  const next = existing.filter((l) => l.id !== id);
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(CHART_LAYOUTS_STORAGE_KEY, JSON.stringify(next));
      if (getActiveChartLayoutId() === id) {
        setActiveChartLayoutId(next[0]?.id ?? GABZ_SUPERTREND_LAYOUT_ID);
      }
    } catch {
      // ignore storage errors
    }
  }
  return next;
}
