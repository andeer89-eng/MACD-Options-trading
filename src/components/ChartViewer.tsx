import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  createChart,
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  AreaSeries,
  BarSeries,
  ColorType,
  CrosshairMode,
  LineStyle,
  LineType,
  PriceScaleMode,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
} from 'lightweight-charts';
import {
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Layers,
  Crosshair,
  Minus,
  GitCommit,
  Target,
  Ruler,
  Trash2,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { Candle, DivergenceSetup } from '../utils/trullasStrategy';
import { calculateNadarayaWatsonEnvelope, calculateSmartMoneyConcepts } from '../utils/luxalgoIndicators';
import {
  loadAllIndicators,
  saveAllIndicators,
  importCustomPineIndicator,
  CustomPineIndicator,
  IndicatorCategory,
} from '../utils/indicatorLibrary';
import {
  calculateCustomIndicatorById,
  calculateOrderFlowCustomIndicator,
} from '../utils/customIndicatorCalculator';
import {
  executePineScriptIndicator,
  type PineExecutionResult,
} from '../utils/pineScriptExecutor';
import {
  loadPineInputOverrides,
  parsePineInputs,
  savePineInputOverrides,
  type PineInputDefinition,
  type PineInputOverridesByIndicator,
  type PineInputValue,
} from '../utils/pineInputSettings';
import { PineScriptOverlay } from './PineScriptOverlay';
import { calculateHeikinAshi } from '../utils/heikinAshi';
import { calculateOrderFlowStrategy, OfsReport } from '../utils/orderFlowStrategy';
import {
  OrderFlowOverlay,
  OfsVisualToggles,
  DEFAULT_OFS_TOGGLES,
} from './OrderFlowOverlay';
import { calculateQuantumMarketXray, QmxReport } from '../utils/quantumMarketXray';
import {
  QuantumMarketXrayOverlay,
  QmxVisualToggles,
  DEFAULT_QMX_TOGGLES,
} from './QuantumMarketXrayOverlay';
import {
  ChartDensityMode,
  OverlayRect,
  resolveFibPriceLineLabel,
  resolveSetupPriceLineLabels,
  getVisibleIndicatorIds,
  toggleHiddenIndicator,
  resolveActiveIndicatorsVisibility,
} from '../utils/chartOverlayPrimitives';
import { calculateSuperTrendPro, SuperTrendProReport } from '../utils/superTrendPro';
import {
  SuperTrendProOverlay,
  SuperTrendVisualToggles,
  DEFAULT_SUPERTREND_TOGGLES,
} from './SuperTrendProOverlay';
import {
  computeVolumeProfile,
  analyzeChartWithPoc,
  VolumeProfileResult,
} from '../utils/volumeProfileEngine';
import { VolumeProfileOverlay } from './VolumeProfileOverlay';
import { calculateSuperKumoMpro, SuperKumoReport } from '../utils/superKumoMpro';
import { SuperKumoOverlay } from './SuperKumoOverlay';
import { calculateVolumeSpikeDetector, VolumeSpikeReport } from '../utils/volumeSpikeDetector';
import { analyzeMarketStructuralContext, MarketStructuralSummary } from '../utils/marketStructuralContext';
import { StructuralZonesOverlay } from './StructuralZonesOverlay';
import { fetchJsonSafe } from '../utils/safeFetchJson';
import { useChartData } from '../hooks/useChartData';
import { useChartShortcuts } from '../hooks/useChartShortcuts';
import { IndicatorsPickerModal, DataAuthenticityModal } from './chart/ChartModals';
import { IndicatorSettingsModal } from './chart/IndicatorSettingsModal';
import { ChartToolbar } from './chart/ChartToolbar';
import { ChartLegendStack } from './chart/ChartLegendStack';
import { ChartTelemetryDrawer, TelemetryModuleKey } from './chart/ChartTelemetryDrawer';
import { ChartRightRail } from './chart/ChartRightRail';
import {
  BOT_QUEUE_EVENT,
  enqueueBotCandidate,
  isAlpacaEquityEligibleSymbol,
  loadBotCandidateQueue,
  removeQueuedBotCandidate,
} from '../utils/botCandidateQueue';
import {
  loadChartLayouts,
  getActiveChartLayoutId,
  setActiveChartLayoutId,
  saveChartLayout,
  deleteChartLayout,
  GABZ_SUPERTREND_LAYOUT_ID,
  type SavedChartLayout,
} from '../utils/chartLayouts';

interface ChartViewerProps {
  initialSymbol?: string;
  onOpenCalculator?: (setup: DivergenceSetup) => void;
}

export type CandleStyleType = 'candles' | 'heikin-ashi' | 'hollow' | 'line' | 'area';

export const ChartViewer: React.FC<ChartViewerProps> = ({
  initialSymbol = 'AAPL',
  onOpenCalculator,
}) => {
  const [symbol, setSymbol] = useState(initialSymbol);
  const [timeframe, setTimeframe] = useState('1d');
  const [chartRange, setChartRange] = useState('1y');

  // Fullscreen / Expanded View State
  const [isExpanded, setIsExpanded] = useState(false);

  // Candle Style Mode: 'candles' | 'heikin-ashi' | 'hollow' | 'line' | 'area'
  const [candleStyle, setCandleStyle] = useState<CandleStyleType>('candles');

  // Scale Mode: 'linear' | 'logarithmic' | 'percentage'
  const [scaleMode, setScaleMode] = useState<'linear' | 'logarithmic' | 'percentage'>('linear');
  const [autoScale, setAutoScale] = useState<boolean>(true);

  // Chart Engine Mode: 'vela-pro' (Vela Custom Studio) | 'vela-workspace' (LuxAlgo Vela Multi-Chart) | 'svg-fallback'
  const [chartMode, setChartMode] = useState<'vela-pro' | 'vela-workspace' | 'svg-fallback'>('vela-pro');
  const [velaLayout, setVelaLayout] = useState<'1' | '2h' | '2v' | '4'>('4');

  // Saved Chart Layouts State (e.g. Gabz_Supertrend)
  const [savedLayouts, setSavedLayouts] = useState<SavedChartLayout[]>(() => loadChartLayouts());
  const [activeLayoutId, setActiveLayoutId] = useState<string>(() => getActiveChartLayoutId());

  const initialActiveLayout = useMemo(() => {
    const found = savedLayouts.find((l) => l.id === activeLayoutId);
    return found ?? savedLayouts.find((l) => l.id === GABZ_SUPERTREND_LAYOUT_ID) ?? savedLayouts[0];
  }, []);

  const [density, setDensity] = useState<ChartDensityMode>(
    () => initialActiveLayout?.density ?? 'standard'
  );
  const [showFloatingHud, setShowFloatingHud] = useState<boolean>(
    () => initialActiveLayout?.showFloatingHud ?? true
  );
  const [telemetryOpen, setTelemetryOpen] = useState<boolean>(false);
  const [telemetryTab, setTelemetryTab] = useState<TelemetryModuleKey>('ofs');
  const [legendReservedRect, setLegendReservedRect] = useState<OverlayRect | null>(null);
  const reservedRects = useMemo(
    () => (legendReservedRect ? [legendReservedRect] : []),
    [legendReservedRect]
  );
  const [collapsedPanes, setCollapsedPanes] = useState<{
    macd: boolean;
    rsi: boolean;
    custom: boolean;
  }>(() => ({
    macd: !(initialActiveLayout?.showMacdPane ?? false),
    rsi: !(initialActiveLayout?.showRsiPane ?? false),
    custom: !(initialActiveLayout?.showSubPane ?? true),
  }));

  const [showLuxAlgoNWE, setShowLuxAlgoNWE] = useState<boolean>(
    () => initialActiveLayout?.showLuxAlgoNWE ?? false
  );

  // Indicator Modal & Active Indicators State
  const ACTIVE_INDICATORS_STORAGE_KEY = 'stageledger_active_chart_indicators';
  const HIDDEN_INDICATORS_STORAGE_KEY = 'stageledger_hidden_chart_indicators';
  const [showIndicatorModal, setShowIndicatorModal] = useState(false);
  const [indicatorSearch, setIndicatorSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [libraryIndicators, setLibraryIndicators] = useState<CustomPineIndicator[]>([]);
  const [activeCustomIndicatorIds, setActiveCustomIndicatorIds] = useState<string[]>(() => {
    if (typeof window === 'undefined') return ['supertrend-v12-pro', 'st-flow'];
    try {
      const saved = localStorage.getItem(ACTIVE_INDICATORS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore storage errors
    }
    return initialActiveLayout?.activeIndicatorIds ?? ['supertrend-v12-pro', 'st-flow'];
  });
  const [hiddenIndicatorIds, setHiddenIndicatorIds] = useState<string[]>(() => {
    if (typeof window === 'undefined') return [];
    try {
      const saved = localStorage.getItem(HIDDEN_INDICATORS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore storage errors
    }
    return initialActiveLayout?.hiddenIndicatorIds ?? [];
  });

  // Live Bucharest & ET Clocks
  const [bucharestTime, setBucharestTime] = useState('');
  const [marketTime, setMarketTime] = useState('');
  const [showDataAuthModal, setShowDataAuthModal] = useState(false);

  // Drawing Toolbar Active Tool & User Placed Drawings
  const [activeDrawTool, setActiveDrawTool] = useState<string | null>('crosshair');
  const [customPriceLines, setCustomPriceLines] = useState<{ id: string; price: number; label: string; color: string }[]>([]);
  const [showFibOverlay, setShowFibOverlay] = useState(false);
  const [showRulerHUD, setShowRulerHUD] = useState(false);

  // Chart Container References
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const velaWorkspaceRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<IChartApi | null>(null);
  const mainPriceSeriesRef = useRef<ISeriesApi<any> | null>(null);
  const setupPriceLinesRef = useRef<{
    trigger: IPriceLine;
    tp1: IPriceLine;
    tp2: IPriceLine;
    sl: IPriceLine;
    setup: DivergenceSetup;
  } | null>(null);
  const setupMarkersPluginRef = useRef<any>(null);
  const customPriceLinesApiRef = useRef<IPriceLine[]>([]);
  const fibPriceLinesRef = useRef<Array<{ line: IPriceLine; name: string; price: number }>>([]);
  const savedLogicalRangeRef = useRef<{ from: number; to: number } | null>(null);
  const lastViewportKeyRef = useRef<string>('');
  const activeDrawToolRef = useRef<string | null>(activeDrawTool);
  const [chartApi, setChartApi] = useState<IChartApi | null>(null);
  const [mainSeriesApi, setMainSeriesApi] = useState<ISeriesApi<any> | null>(null);
  const [subPaneIndex, setSubPaneIndex] = useState<number | null>(null);
  const [ofsToggles, setOfsToggles] = useState<OfsVisualToggles>(DEFAULT_OFS_TOGGLES);
  const [qmxToggles, setQmxToggles] = useState<QmxVisualToggles>(DEFAULT_QMX_TOGGLES);
  const [superTrendToggles, setSuperTrendToggles] = useState<SuperTrendVisualToggles>(DEFAULT_SUPERTREND_TOGGLES);
  const [showVolumeProfile, setShowVolumeProfile] = useState<boolean>(
    () => initialActiveLayout?.showVolumeProfile ?? true
  );
  const [showInstitutionalZones, setShowInstitutionalZones] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      const saved = localStorage.getItem('stageledger_show_inst_zones');
      if (saved !== null) return saved === 'true';
    } catch {
      // ignore storage errors
    }
    return initialActiveLayout?.showInstitutionalZones ?? false;
  });
  const [isInstZonesHidden, setIsInstZonesHidden] = useState<boolean>(false);
  const [visibleVolumeProfile, setVisibleVolumeProfile] = useState<VolumeProfileResult | null>(null);

  // Universal Pine Script runtime results & user-customizable indicator inputs
  const [pineInputOverrides, setPineInputOverrides] = useState<PineInputOverridesByIndicator>(() =>
    loadPineInputOverrides()
  );
  const [settingsModalIndicatorId, setSettingsModalIndicatorId] = useState<string | null>(null);
  const [pineResultsMap, setPineResultsMap] = useState<Record<string, PineExecutionResult>>({});
  const [pineSubPaneSeriesMap, setPineSubPaneSeriesMap] = useState<Record<string, ISeriesApi<any>>>({});

  // Inline Pine Script importer state inside fx Indicators modal
  const [showInlineImporter, setShowInlineImporter] = useState(false);
  const [inlinePineCode, setInlinePineCode] = useState('');
  const [inlinePineName, setInlinePineName] = useState('');
  const [inlinePineCategory, setInlinePineCategory] = useState<IndicatorCategory>('Trend');
  const [inlinePineTesting, setInlinePineTesting] = useState(false);
  const [inlinePineError, setInlinePineError] = useState<string | null>(null);
  const [inlinePineStatus, setInlinePineStatus] = useState<{
    valid: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    activeDrawToolRef.current = activeDrawTool;
  }, [activeDrawTool]);

  // Hover Crosshair Legend values
  const [hoverData, setHoverData] = useState<{
    time?: string;
    open?: number;
    high?: number;
    low?: number;
    close?: number;
    volume?: number;
    macd?: number;
    signal?: number;
    hist?: number;
    rsi?: number;
  } | null>(null);

  const visibleCustomIndicatorIds = useMemo(
    () => getVisibleIndicatorIds(activeCustomIndicatorIds, hiddenIndicatorIds),
    [activeCustomIndicatorIds, hiddenIndicatorIds]
  );

  const indicatorsVisibility = useMemo(
    () =>
      resolveActiveIndicatorsVisibility({
        activeCustomIds: activeCustomIndicatorIds,
        hiddenCustomIds: hiddenIndicatorIds,
        showInstitutionalZones,
        isInstZonesHidden,
      }),
    [activeCustomIndicatorIds, hiddenIndicatorIds, showInstitutionalZones, isInstZonesHidden]
  );

  const allIndicatorsHidden = indicatorsVisibility.allHidden;

  const isOfsDataNeeded = activeCustomIndicatorIds.some(
    (id) => id.toLowerCase().includes('ofs') || id.toLowerCase().includes('order-flow-strategy')
  );

  const isOfsActive = visibleCustomIndicatorIds.some(
    (id) => id.toLowerCase().includes('ofs') || id.toLowerCase().includes('order-flow-strategy')
  );

  const {
    loading,
    candles,
    indicatorPoints,
    divergences,
    secData,
    feedMeta,
    activeSetup,
    ltfCandles,
    autoRefresh,
    setAutoRefresh,
    countdown,
    loadChartData,
  } = useChartData({ symbol, timeframe, chartRange, isOfsActive: isOfsDataNeeded });

  const isQmxActive = visibleCustomIndicatorIds.some((id) => {
    const norm = id.toLowerCase();
    if (norm.includes('qmx') || norm.includes('quantum')) return true;
    const matchInd = libraryIndicators.find((l) => l.id === id);
    if (matchInd && (matchInd.name.toLowerCase().includes('quantum') || matchInd.name.toLowerCase().includes('qmx'))) {
      return true;
    }
    return false;
  });

  const isLegacySuperTrendId = (id: string) => {
    const norm = id.toLowerCase();
    return norm === 'supertrend-v9-pro' || (norm.includes('supertrend') && !norm.includes('v12'));
  };

  const isSuperTrendActive = visibleCustomIndicatorIds.some(isLegacySuperTrendId);
  const isV12SuperTrendActive = visibleCustomIndicatorIds.some((id) =>
    id.toLowerCase().includes('supertrend-v12')
  );
  const hasAnySuperTrendActive = visibleCustomIndicatorIds.some((id) =>
    id.toLowerCase().includes('supertrend')
  );
  const isSuperKumoActive = visibleCustomIndicatorIds.some((id) =>
    id.toLowerCase().includes('superkumo')
  );
  const isVolumeSpikeActive = visibleCustomIndicatorIds.some((id) =>
    id.toLowerCase().includes('volume-spike')
  );
  const hasSuperTrendRightHud =
    showFloatingHud && isSuperTrendActive && (superTrendToggles.table || superTrendToggles.legend);

  // Sync if initialSymbol prop changes
  useEffect(() => {
    if (initialSymbol) setSymbol(initialSymbol);
  }, [initialSymbol]);

  // Load Indicator Library & sync active indicator changes across views
  useEffect(() => {
    setLibraryIndicators(loadAllIndicators());
    const handleSync = () => {
      setLibraryIndicators(loadAllIndicators());
      try {
        const saved = localStorage.getItem(ACTIVE_INDICATORS_STORAGE_KEY);
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed)) setActiveCustomIndicatorIds(parsed);
        }
      } catch {
        // ignore storage errors
      }
    };
    window.addEventListener('stageledger:indicators-changed', handleSync);
    return () => window.removeEventListener('stageledger:indicators-changed', handleSync);
  }, []);

  const [queuedBotSymbols, setQueuedBotSymbols] = useState<string[]>(() =>
    loadBotCandidateQueue()
      .filter((q) => q.status === 'QUEUED')
      .map((q) => q.symbol.toUpperCase())
  );

  useEffect(() => {
    const syncBotQueue = () => {
      setQueuedBotSymbols(
        loadBotCandidateQueue()
          .filter((q) => q.status === 'QUEUED')
          .map((q) => q.symbol.toUpperCase())
      );
    };
    window.addEventListener(BOT_QUEUE_EVENT, syncBotQueue);
    window.addEventListener('storage', syncBotQueue);
    return () => {
      window.removeEventListener(BOT_QUEUE_EVENT, syncBotQueue);
      window.removeEventListener('storage', syncBotQueue);
    };
  }, []);

  // Strictly sorted, deduplicated candles shared across chart, Pine runtime & flagship overlays
  const uniqueChartCandles = useMemo(() => {
    const sorted = [...candles].sort((a, b) => a.timestamp - b.timestamp);
    const seen = new Set<number>();
    const out: Candle[] = [];
    for (const c of sorted) {
      const sec = Math.floor(c.timestamp / 1000);
      if (!seen.has(sec)) {
        seen.add(sec);
        out.push(c);
      }
    }
    return out;
  }, [candles]);

  const effectiveChartCandles = useMemo(
    () => (candleStyle === 'heikin-ashi' ? calculateHeikinAshi(uniqueChartCandles) : uniqueChartCandles),
    [uniqueChartCandles, candleStyle]
  );

  const hasRightEdgeSetupPriceLines = useMemo(() => {
    if (showFibOverlay) return true;
    if (!activeSetup || uniqueChartCandles.length === 0) return false;
    const lastClose = uniqueChartCandles[uniqueChartCandles.length - 1]?.close ?? 0;
    if (lastClose <= 0) return false;
    return Math.abs(activeSetup.triggerPrice - lastClose) / lastClose <= 0.18;
  }, [activeSetup, uniqueChartCandles, showFibOverlay]);

  const isFlagshipCustomId = (id: string) => {
    const norm = id.toLowerCase();
    if (isLegacySuperTrendId(id)) return true;
    if (norm.includes('superkumo')) return true;
    if (norm.includes('volume-spike')) return true;
    if (norm.includes('ofs') || norm.includes('order-flow-strategy')) return true;
    if (norm.includes('qmx') || norm.includes('quantum')) return true;
    const matchInd = libraryIndicators.find((l) => l.id === id);
    if (
      matchInd &&
      (matchInd.name.toLowerCase().includes('quantum') ||
        matchInd.name.toLowerCase().includes('qmx'))
    ) {
      return true;
    }
    return false;
  };

  const parsedInputsById = useMemo(() => {
    const map = new Map<string, PineInputDefinition[]>();
    for (const ind of libraryIndicators) {
      if (isFlagshipCustomId(ind.id)) continue;
      if (!ind.pineCode?.trim()) continue;
      const defs = parsePineInputs(ind.pineCode);
      if (defs.length > 0) {
        map.set(ind.id, defs);
      }
    }
    return map;
  }, [libraryIndicators]);

  const configurableIndicatorIds = useMemo(
    () => new Set<string>(parsedInputsById.keys()),
    [parsedInputsById]
  );

  const modifiedIndicatorIds = useMemo(() => {
    const mod = new Set<string>();
    for (const [id, defs] of parsedInputsById.entries()) {
      const ov = pineInputOverrides[id];
      if (!ov) continue;
      const hasDiff = defs.some(
        (d) =>
          Object.prototype.hasOwnProperty.call(ov, d.varName) &&
          ov[d.varName] !== d.defaultValue
      );
      if (hasDiff) mod.add(id);
    }
    return mod;
  }, [parsedInputsById, pineInputOverrides]);

  const handleChangePineInputValue = (
    indicatorId: string,
    varName: string,
    value: PineInputValue
  ) => {
    setPineInputOverrides((prev) => {
      const next: PineInputOverridesByIndicator = {
        ...prev,
        [indicatorId]: {
          ...(prev[indicatorId] || {}),
          [varName]: value,
        },
      };
      savePineInputOverrides(next);
      return next;
    });
  };

  const handleResetPineInputs = (indicatorId: string) => {
    setPineInputOverrides((prev) => {
      if (!prev[indicatorId]) return prev;
      const next = { ...prev };
      delete next[indicatorId];
      savePineInputOverrides(next);
      return next;
    });
  };

  // Dynamically compile & execute all active Pine Script indicators (built-ins + any newly imported scripts)
  useEffect(() => {
    if (uniqueChartCandles.length === 0) {
      setPineResultsMap((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }

    const runnableIds = activeCustomIndicatorIds.filter((id) => !isFlagshipCustomId(id));
    if (runnableIds.length === 0) {
      setPineResultsMap((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }

    let cancelled = false;
    (async () => {
      const nextEntries = await Promise.all(
        runnableIds.map(async (id) => {
          const ind = libraryIndicators.find((item) => item.id === id);
          if (!ind || !ind.pineCode?.trim()) {
            return [id, null] as const;
          }
          const res = await executePineScriptIndicator(ind, uniqueChartCandles, {
            symbol,
            timeframe,
            inputOverrides: pineInputOverrides[id],
          });
          return [id, res] as const;
        })
      );

      if (cancelled) return;
      const nextMap: Record<string, PineExecutionResult> = {};
      for (const [id, res] of nextEntries) {
        if (res) nextMap[id] = res;
      }
      setPineResultsMap(nextMap);
    })();

    return () => {
      cancelled = true;
    };
  }, [activeCustomIndicatorIds, libraryIndicators, uniqueChartCandles, symbol, timeframe, pineInputOverrides]);

  // Live Clocks Timer
  useEffect(() => {
    const updateClocks = () => {
      const now = new Date();
      try {
        setBucharestTime(
          now.toLocaleTimeString('ro-RO', {
            timeZone: 'Europe/Bucharest',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          }) + ' EET'
        );
        setMarketTime(
          now.toLocaleTimeString('en-US', {
            timeZone: 'America/New_York',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          }) + ' ET'
        );
      } catch {
        setBucharestTime(now.toLocaleTimeString());
        setMarketTime(now.toLocaleTimeString());
      }
    };
    updateClocks();
    const timer = setInterval(updateClocks, 1000);
    return () => clearInterval(timer);
  }, []);

  // Escape / F / Alt+R keyboard shortcuts
  useChartShortcuts({
    showIndicatorModal,
    setShowIndicatorModal,
    showDataAuthModal,
    setShowDataAuthModal,
    activeDrawToolRef,
    setActiveDrawTool,
    isExpanded,
    setIsExpanded,
    chartInstanceRef,
    setAutoScale,
  });

  // Persist hidden indicators cleanly
  const updateHiddenIndicators = (updater: (prev: string[]) => string[]) => {
    setHiddenIndicatorIds((prev) => {
      const next = updater(prev);
      try {
        localStorage.setItem(HIDDEN_INDICATORS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const toggleIndicatorVisibility = (id: string) => {
    updateHiddenIndicators((prev) => toggleHiddenIndicator(prev, id));
  };

  const toggleAllIndicatorsEye = () => {
    const nextHide = !allIndicatorsHidden;
    if (showInstitutionalZones) {
      setIsInstZonesHidden(nextHide);
    }
    updateHiddenIndicators((prev) => {
      if (nextHide) {
        return Array.from(new Set([...prev, ...activeCustomIndicatorIds]));
      }
      return prev.filter((id) => !activeCustomIndicatorIds.includes(id));
    });
  };

  const applySavedChartLayout = (layout: SavedChartLayout) => {
    setActiveLayoutId(layout.id);
    setActiveChartLayoutId(layout.id);
    setActiveCustomIndicatorIds([...layout.activeIndicatorIds]);
    setHiddenIndicatorIds([...layout.hiddenIndicatorIds]);
    setCandleStyle(layout.candleStyle);
    setScaleMode(layout.scaleMode);
    setAutoScale(layout.autoScale);
    setShowLuxAlgoNWE(layout.showLuxAlgoNWE);
    setShowVolumeProfile(layout.showVolumeProfile);
    setShowInstitutionalZones(layout.showInstitutionalZones);
    setDensity(layout.density ?? 'standard');
    setCollapsedPanes({
      macd: !(layout.showMacdPane ?? false),
      rsi: !(layout.showRsiPane ?? false),
      custom: !(layout.showSubPane ?? true),
    });
    setShowFloatingHud(layout.showFloatingHud ?? true);
    setIsInstZonesHidden(false);
    try {
      localStorage.setItem(ACTIVE_INDICATORS_STORAGE_KEY, JSON.stringify(layout.activeIndicatorIds));
      localStorage.setItem(HIDDEN_INDICATORS_STORAGE_KEY, JSON.stringify(layout.hiddenIndicatorIds));
      localStorage.setItem('stageledger_show_inst_zones', String(layout.showInstitutionalZones));
    } catch {
      // ignore storage errors
    }
  };

  const handleSaveCurrentLayout = (nameToSave: string, targetId?: string) => {
    const clean = nameToSave.trim();
    if (!clean) return;
    const { layouts, savedLayout } = saveChartLayout({
      id: targetId,
      name: clean,
      activeIndicatorIds: activeCustomIndicatorIds,
      hiddenIndicatorIds,
      candleStyle,
      scaleMode,
      autoScale,
      showLuxAlgoNWE,
      showVolumeProfile,
      showInstitutionalZones,
      density,
      showMacdPane: !collapsedPanes.macd,
      showRsiPane: !collapsedPanes.rsi,
      showSubPane: !collapsedPanes.custom,
      showFloatingHud,
      timeframe,
      chartRange,
    });
    setSavedLayouts(layouts);
    setActiveLayoutId(savedLayout.id);
  };

  const handleDeleteSavedLayout = (id: string) => {
    const next = deleteChartLayout(id);
    setSavedLayouts(next);
    setActiveLayoutId(getActiveChartLayoutId());
  };

  const handleInspectIndicator = (id: string) => {
    const norm = id.toLowerCase();
    if (norm.includes('ofs') || norm.includes('order-flow-strategy')) {
      setTelemetryTab('ofs');
    } else if (norm.includes('qmx') || norm.includes('quantum')) {
      setTelemetryTab('qmx');
    } else if (isLegacySuperTrendId(id)) {
      setTelemetryTab('st9');
    } else {
      setTelemetryTab(`pine:${id}`);
    }
    setTelemetryOpen(true);
  };

  // Toggle Custom Indicator (Add / Full Remove)
  const toggleIndicator = (id: string) => {
    const norm = id.toLowerCase();
    const wasActive = activeCustomIndicatorIds.includes(id);
    if (!wasActive) {
      if (norm.includes('ofs') || norm.includes('order-flow-strategy')) {
        setTelemetryTab('ofs');
      } else if (norm.includes('qmx') || norm.includes('quantum')) {
        setTelemetryTab('qmx');
      }
    }
    updateHiddenIndicators((prev) => prev.filter((item) => item !== id));
    setActiveCustomIndicatorIds((prev) => {
      const next = prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id];
      try {
        localStorage.setItem(ACTIVE_INDICATORS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  // Zoom control helpers
  const handleZoomIn = () => {
    if (chartInstanceRef.current) {
      const ts = chartInstanceRef.current.timeScale();
      const range = ts.getVisibleLogicalRange();
      if (range) {
        const mid = (range.from + range.to) / 2;
        const half = (range.to - range.from) * 0.35;
        ts.setVisibleLogicalRange({ from: mid - half, to: mid + half });
      }
    }
  };

  const handleZoomOut = () => {
    if (chartInstanceRef.current) {
      const ts = chartInstanceRef.current.timeScale();
      const range = ts.getVisibleLogicalRange();
      if (range) {
        const mid = (range.from + range.to) / 2;
        const half = (range.to - range.from) * 0.75;
        ts.setVisibleLogicalRange({ from: mid - half, to: mid + half });
      }
    }
  };

  const handleFitContent = () => {
    if (chartInstanceRef.current) {
      chartInstanceRef.current.timeScale().fitContent();
      chartInstanceRef.current.priceScale('right').applyOptions({ autoScale: true });
      setAutoScale(true);
    }
  };

  // Add support/resistance price line at specific price or last close
  const handleAddPriceLine = (explicitPrice?: number) => {
    if (candles.length === 0 && explicitPrice === undefined) return;
    const targetPrice =
      typeof explicitPrice === 'number' && Number.isFinite(explicitPrice)
        ? explicitPrice
        : candles[candles.length - 1].close;
    const newLine = {
      id: `line-${Date.now()}-${Math.round(targetPrice * 100)}`,
      price: targetPrice,
      label: `S/R $${targetPrice.toFixed(2)}`,
      color: '#38bdf8',
    };
    setCustomPriceLines((prev) => [...prev, newLine]);
  };

  const handleClearDrawings = () => {
    setCustomPriceLines([]);
    setShowFibOverlay(false);
    setShowRulerHUD(false);
    setActiveDrawTool('crosshair');
  };

  // ============================================================================
  // RENDER VELA CUSTOM STUDIO (HIGH-PERFORMANCE CANVAS ENGINE)
  // ============================================================================
  useEffect(() => {
    if (chartMode !== 'vela-pro' || !chartContainerRef.current || candles.length === 0) {
      return;
    }

    // Clean up previous chart instance
    if (chartInstanceRef.current) {
      chartInstanceRef.current.remove();
      chartInstanceRef.current = null;
    }

    const container = chartContainerRef.current;
    container.innerHTML = '';
    const containerWidth = container.clientWidth || 800;
    const containerHeight = container.clientHeight > 100 ? container.clientHeight : 0;
    const chartHeight =
      containerHeight > 0
        ? containerHeight
        : isExpanded
        ? Math.max(480, window.innerHeight - 160)
        : 600;

    // Create Chart with high-contrast Dark theme & full TradingView scroll/scale ergonomics
    const chart = createChart(container, {
      width: containerWidth,
      height: chartHeight,
      layout: {
        background: { type: ColorType.Solid, color: '#09090b' },
        textColor: '#a1a1aa',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        attributionLogo: false,
      } as any,
      grid: {
        vertLines: { color: '#18181b', style: LineStyle.Dotted },
        horzLines: { color: '#18181b', style: LineStyle.Dotted },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: '#10b981',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#059669',
        },
        horzLine: {
          color: '#10b981',
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: '#059669',
        },
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: { time: true, price: true },
        axisDoubleClickReset: { time: true, price: true },
      },
      kineticScroll: {
        mouse: true,
        touch: true,
      },
      rightPriceScale: {
        borderColor: '#27272a',
        autoScale,
        mode:
          scaleMode === 'logarithmic'
            ? PriceScaleMode.Logarithmic
            : scaleMode === 'percentage'
            ? PriceScaleMode.Percentage
            : PriceScaleMode.Normal,
        scaleMargins: {
          top: 0.08,
          bottom: 0.14,
        },
      },
      timeScale: {
        borderColor: '#27272a',
        timeVisible: true,
        secondsVisible: false,
        rightBarStaysOnScroll: false,
        barSpacing: 9,
        minBarSpacing: 1.2,
        maxBarSpacing: 58,
        allowShiftVisibleRangeOnWhitespaceReplacement: true,
        rightOffset: isV12SuperTrendActive ? 34 : hasAnySuperTrendActive ? 18 : 6,
      },
    });
    chartInstanceRef.current = chart;

    // Prepare strictly sorted, deduplicated candle data
    const sortedCandles = [...candles].sort((a, b) => a.timestamp - b.timestamp);
    const uniqueCandles: Candle[] = [];
    const seenTimes = new Set<number>();

    for (const c of sortedCandles) {
      const sec = Math.floor(c.timestamp / 1000);
      if (!seenTimes.has(sec)) {
        seenTimes.add(sec);
        uniqueCandles.push(c);
      }
    }

    // Determine candles according to style (Standard vs Heikin-Ashi)
    const effectiveCandles =
      candleStyle === 'heikin-ashi' ? calculateHeikinAshi(uniqueCandles) : uniqueCandles;

    // 1. Add Main Price Series depending on selected candleStyle
    let mainSeries: any;

    if (candleStyle === 'line') {
      mainSeries = chart.addSeries(LineSeries, {
        color: '#10b981',
        lineWidth: 2,
        priceLineVisible: true,
      }, 0);
      mainSeries.setData(
        effectiveCandles.map((c) => ({
          time: Math.floor(c.timestamp / 1000) as any,
          value: c.close,
        }))
      );
    } else if (candleStyle === 'area') {
      mainSeries = chart.addSeries(AreaSeries, {
        topColor: 'rgba(16, 185, 129, 0.4)',
        bottomColor: 'rgba(16, 185, 129, 0.0)',
        lineColor: '#10b981',
        lineWidth: 2,
        priceLineVisible: true,
      }, 0);
      mainSeries.setData(
        effectiveCandles.map((c) => ({
          time: Math.floor(c.timestamp / 1000) as any,
          value: c.close,
        }))
      );
    } else if (candleStyle === 'hollow') {
      mainSeries = chart.addSeries(CandlestickSeries, {
        upColor: '#09090b',
        downColor: '#f43f5e',
        borderVisible: true,
        borderUpColor: '#10b981',
        borderDownColor: '#f43f5e',
        wickUpColor: '#10b981',
        wickDownColor: '#f43f5e',
      }, 0);
      mainSeries.setData(
        effectiveCandles.map((c) => ({
          time: Math.floor(c.timestamp / 1000) as any,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }))
      );
    } else {
      // Standard Candles & Heikin-Ashi
      mainSeries = chart.addSeries(CandlestickSeries, {
        upColor: '#10b981',
        downColor: '#f43f5e',
        borderVisible: true,
        borderUpColor: '#10b981',
        borderDownColor: '#f43f5e',
        wickUpColor: '#34d399',
        wickDownColor: '#fb7185',
      }, 0);
      mainSeries.setData(
        effectiveCandles.map((c) => ({
          time: Math.floor(c.timestamp / 1000) as any,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
        }))
      );
    }
    mainPriceSeriesRef.current = mainSeries;

    // 2. Volume Series (Pane 0 bottom overlay)
    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '', // Overlay
    }, 0);

    volumeSeries.priceScale().applyOptions({
      scaleMargins: {
        top: 0.8,
        bottom: 0,
      },
    });

    volumeSeries.setData(
      effectiveCandles.map((c) => ({
        time: Math.floor(c.timestamp / 1000) as any,
        value: c.volume,
        color: c.close >= c.open ? 'rgba(16, 185, 129, 0.4)' : 'rgba(244, 63, 94, 0.4)',
      }))
    );

    // 3. Allocate pane indices dynamically (omitting hidden MACD / RSI / custom sub-panes = 0px residual strips)
    let nextPaneIdx = 1;
    const macdPaneIdx = !collapsedPanes.macd ? nextPaneIdx++ : null;
    const rsiPaneIdx = !collapsedPanes.rsi ? nextPaneIdx++ : null;
    const customSubPaneIdx = !collapsedPanes.custom ? nextPaneIdx : null;
    let actualCustomSubPaneUsed = false;

    // 4. Pillar 1: MACD Pane (only created when visible)
    let macdSeries: ISeriesApi<any> | null = null;
    let signalSeries: ISeriesApi<any> | null = null;
    let histSeries: ISeriesApi<any> | null = null;

    if (macdPaneIdx !== null) {
      macdSeries = chart.addSeries(LineSeries, {
        color: '#38bdf8',
        lineWidth: 2,
        priceLineVisible: false,
      }, macdPaneIdx);

      signalSeries = chart.addSeries(LineSeries, {
        color: '#fb923c',
        lineWidth: 1,
        priceLineVisible: false,
      }, macdPaneIdx);

      histSeries = chart.addSeries(HistogramSeries, {
        priceLineVisible: false,
      }, macdPaneIdx);

      const macdData = [];
      const signalData = [];
      const histData = [];

      for (let i = 0; i < uniqueCandles.length; i++) {
        const time = Math.floor(uniqueCandles[i].timestamp / 1000) as any;
        const ind = indicatorPoints[i];
        if (ind) {
          macdData.push({ time, value: ind.macd });
          signalData.push({ time, value: ind.signal });
          histData.push({
            time,
            value: ind.histogram,
            color: ind.histogram >= 0 ? 'rgba(16, 185, 129, 0.75)' : 'rgba(244, 63, 94, 0.75)',
          });
        }
      }

      macdSeries.setData(macdData);
      signalSeries.setData(signalData);
      histSeries.setData(histData);

      histSeries.createPriceLine({
        price: 0,
        color: '#52525b',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: false,
        title: '0',
      });
    }

    // 5. Pillar 2: RSI Pane (only created when visible)
    let rsiSeries: ISeriesApi<any> | null = null;

    if (rsiPaneIdx !== null) {
      rsiSeries = chart.addSeries(LineSeries, {
        color: '#c084fc',
        lineWidth: 2,
        priceLineVisible: false,
      }, rsiPaneIdx);

      const rsiData = [];
      for (let i = 0; i < uniqueCandles.length; i++) {
        const time = Math.floor(uniqueCandles[i].timestamp / 1000) as any;
        const ind = indicatorPoints[i];
        if (ind) {
          rsiData.push({ time, value: ind.rsi });
        }
      }
      rsiSeries.setData(rsiData);

      rsiSeries.createPriceLine({
        price: 70,
        color: '#f43f5e',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: '70 OB',
      });

      rsiSeries.createPriceLine({
        price: 50,
        color: '#52525b',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: false,
        title: '50',
      });

      rsiSeries.createPriceLine({
        price: 30,
        color: '#10b981',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: '30 OS',
      });
    }

    // 6. LuxAlgo Nadaraya-Watson Envelope (NWE) overlay
    if (showLuxAlgoNWE) {
      const nwe = calculateNadarayaWatsonEnvelope(uniqueCandles, 8.0, 2.5);
      if (nwe && nwe.yhat && nwe.yhat.length > 0) {
        const nweCenterSeries = chart.addSeries(LineSeries, {
          color: 'rgba(56, 189, 248, 0.7)',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          priceLineVisible: false,
        }, 0);

        const nweUpperSeries = chart.addSeries(LineSeries, {
          color: 'rgba(244, 63, 94, 0.8)',
          lineWidth: 1,
          priceLineVisible: false,
        }, 0);

        const nweLowerSeries = chart.addSeries(LineSeries, {
          color: 'rgba(16, 185, 129, 0.8)',
          lineWidth: 1,
          priceLineVisible: false,
        }, 0);

        const centerData = [];
        const upperData = [];
        const lowerData = [];

        for (let i = 0; i < nwe.timestamps.length; i++) {
          const t = Math.floor(nwe.timestamps[i] / 1000) as any;
          centerData.push({ time: t, value: nwe.yhat[i] });
          upperData.push({ time: t, value: nwe.upper[i] });
          lowerData.push({ time: t, value: nwe.lower[i] });
        }

        nweCenterSeries.setData(centerData);
        nweUpperSeries.setData(upperData);
        nweLowerSeries.setData(lowerData);
      }
    }

    // 7. Render Visible Custom Indicators from Library (Universal PineTS + Flagship Fallbacks)
    const nextSubPaneSeriesMap: Record<string, ISeriesApi<any>> = {};
    for (const customId of visibleCustomIndicatorIds) {
      if (customId.toLowerCase().includes('volume-spike')) {
        if (customSubPaneIdx === null) continue;
        const vsRep = calculateVolumeSpikeDetector(uniqueCandles);
        if (vsRep.bars.length > 0) {
          actualCustomSubPaneUsed = true;
          const buyHist = chart.addSeries(HistogramSeries, {
            priceFormat: { type: 'volume' },
            priceLineVisible: false,
          }, customSubPaneIdx);
          buyHist.setData(
            vsRep.bars.map((b) => ({
              time: b.time as any,
              value: Math.round(b.buyVol),
              color: b.isSpike ? (b.isBuyDom ? '#00e676' : '#6ee7b7') : 'rgba(16, 185, 129, 0.78)',
            }))
          );
          buyHist.createPriceLine({
            price: 0,
            color: '#52525b',
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: false,
            title: '0',
          });

          const sellHist = chart.addSeries(HistogramSeries, {
            priceFormat: { type: 'volume' },
            priceLineVisible: false,
          }, customSubPaneIdx);
          sellHist.setData(
            vsRep.bars.map((b) => ({
              time: b.time as any,
              value: -Math.round(b.sellVol),
              color: b.isSpike ? (!b.isBuyDom ? '#ff1744' : '#fda4af') : 'rgba(244, 63, 94, 0.78)',
            }))
          );

          const volMaLine = chart.addSeries(LineSeries, {
            color: '#94a3b8',
            lineWidth: 2,
            priceFormat: { type: 'volume' },
            priceLineVisible: false,
          }, customSubPaneIdx);
          volMaLine.setData(
            vsRep.bars.map((b) => ({
              time: b.time as any,
              value: Math.round(b.volMA),
            }))
          );

          const spikeMarkers: any[] = [];
          let lastMarkerIdx = -10;
          for (let idx = 0; idx < vsRep.bars.length; idx++) {
            const b = vsRep.bars[idx];
            if (!b.isSpike && !b.isChurn) continue;
            if (!b.isChurn && idx - lastMarkerIdx < 4 && b.zScore < 2.8) continue;
            lastMarkerIdx = idx;
            spikeMarkers.push({
              time: b.time as any,
              position: (b.isBuyDom ? 'aboveBar' : 'belowBar') as 'aboveBar' | 'belowBar',
              color: b.isChurn ? '#38bdf8' : '#f59e0b',
              shape: (b.isChurn ? 'circle' : b.isBuyDom ? 'arrowUp' : 'arrowDown') as
                | 'circle'
                | 'arrowUp'
                | 'arrowDown',
              text: b.isChurn ? 'CHURN' : `Z${b.zScore.toFixed(1)}`,
            });
          }
          if (spikeMarkers.length > 0) {
            try {
              createSeriesMarkers(volMaLine, spikeMarkers.slice(-9));
            } catch {
              // ignore marker edge cases
            }
          }
        }
        continue;
      }

      if (isFlagshipCustomId(customId)) {
        // Flagship overlays (SuperTrendProOverlay, SuperKumoOverlay, OrderFlowOverlay, QuantumMarketXrayOverlay) render their own full suites
        continue;
      }

      const pineRes = pineResultsMap[customId];
      if (pineRes) {
        if (!pineRes.ok) continue;
        if (!pineRes.overlay && customSubPaneIdx === null) continue;
        const paneIdx = pineRes.overlay ? 0 : (customSubPaneIdx as number);
        if (!pineRes.overlay) {
          actualCustomSubPaneUsed = true;
        }
        let subPaneAnchorSeries: ISeriesApi<any> | null = null;

        // Filter out ST Flow 1D/2D/1W/1M strip plots from LWC when primary oscillator plots exist;
        // PineScriptOverlay renders crisp discrete tile rows directly in the lower 34% canvas lane.
        const isStripPlotDef = (p: { name: string; histbase?: number }) =>
          /^\d+(?:D|W|M)\s+strip$/i.test(p.name.trim()) ||
          (p.histbase !== undefined && p.histbase <= -100);
        const nonStripPlots = !pineRes.overlay
          ? pineRes.plots.filter((p) => !isStripPlotDef(p))
          : pineRes.plots;
        const plotsForLwc = nonStripPlots.length > 0 ? nonStripPlots : pineRes.plots;
        const hasCanvasStrips =
          !pineRes.overlay && nonStripPlots.length > 0 && pineRes.plots.length > nonStripPlots.length;

        for (const plot of plotsForLwc) {
          if (plot.style === 'circles' || plot.style === 'cross' || plot.style === 'linebr') {
            if (pineRes.overlay) {
              // Handled on Pane 0 canvas by PineScriptOverlay
              continue;
            }
            const ptSeries = chart.addSeries(LineSeries, {
              color: plot.color,
              lineWidth: (plot.lineWidth as any) || 2,
              lineVisible: plot.style === 'linebr',
              pointMarkersVisible: plot.style !== 'linebr',
              priceLineVisible: false,
            }, paneIdx);
            ptSeries.setData(
              plot.points.map((pt) => ({
                time: pt.time as any,
                value: pt.value,
              }))
            );
            if (!subPaneAnchorSeries) subPaneAnchorSeries = ptSeries;
          } else if (plot.style === 'histogram' || plot.style === 'columns') {
            const histSubSeries = chart.addSeries(HistogramSeries, {
              color: plot.color,
              base: plot.histbase ?? 0,
              lastValueVisible: plot.histbase === undefined,
              priceLineVisible: false,
            }, paneIdx);
            histSubSeries.setData(
              plot.points.map((pt) => ({
                time: pt.time as any,
                value: pt.value,
                color: pt.color || plot.color,
              }))
            );
            if (!subPaneAnchorSeries) subPaneAnchorSeries = histSubSeries;
          } else if (plot.style === 'area') {
            const areaSeries = chart.addSeries(AreaSeries, {
              lineColor: plot.color,
              topColor: plot.color.startsWith('#') ? `${plot.color}44` : 'rgba(56, 189, 248, 0.25)',
              bottomColor: 'rgba(0, 0, 0, 0)',
              lineWidth: (plot.lineWidth as any) || 2,
              priceLineVisible: false,
            }, paneIdx);
            areaSeries.setData(
              plot.points.map((pt) => ({
                time: pt.time as any,
                value: pt.value,
              }))
            );
            if (!subPaneAnchorSeries) subPaneAnchorSeries = areaSeries;
          } else {
            const plotSeries = chart.addSeries(LineSeries, {
              color: plot.color,
              lineWidth: (plot.lineWidth as any) || 2,
              lineType: plot.style === 'stepline' ? LineType.WithSteps : LineType.Simple,
              priceLineVisible: false,
            }, paneIdx);
            plotSeries.setData(
              plot.points.map((pt) => ({
                time: pt.time as any,
                value: pt.value,
                ...(pt.color ? { color: pt.color } : {}),
              }))
            );
            if (!subPaneAnchorSeries) subPaneAnchorSeries = plotSeries;
          }
        }

        // Reserve bottom space for ST Flow discrete 1D/2D/1W/1M canvas strip tiles & legend
        if (!pineRes.overlay && subPaneAnchorSeries && hasCanvasStrips) {
          try {
            subPaneAnchorSeries.priceScale().applyOptions({
              scaleMargins: { top: 0.14, bottom: 0.42 },
            });
          } catch {
            // ignore
          }
        }

        // Render hline(...) levels cleanly
        if (pineRes.hlines.length > 0) {
          let hlineTarget: ISeriesApi<any> | null = pineRes.overlay
            ? mainSeries
            : subPaneAnchorSeries;
          if (!hlineTarget && !pineRes.overlay && uniqueCandles.length >= 2) {
            const basePrice = pineRes.hlines[0].price;
            const anchor = chart.addSeries(LineSeries, {
              color: 'rgba(0,0,0,0)',
              lineVisible: false,
              priceLineVisible: false,
              lastValueVisible: false,
            }, paneIdx);
            anchor.setData([
              { time: Math.floor(uniqueCandles[0].timestamp / 1000) as any, value: basePrice },
              { time: Math.floor(uniqueCandles[uniqueCandles.length - 1].timestamp / 1000) as any, value: basePrice },
            ]);
            hlineTarget = anchor;
            subPaneAnchorSeries = anchor;
          }
          if (hlineTarget) {
            for (const hl of pineRes.hlines) {
              hlineTarget.createPriceLine({
                price: hl.price,
                color: hl.color,
                lineWidth: (hl.lineWidth as any) || 1,
                lineStyle:
                  hl.style === 'dashed'
                    ? LineStyle.Dashed
                    : hl.style === 'dotted'
                      ? LineStyle.Dotted
                      : LineStyle.Solid,
                axisLabelVisible: true,
                title: pineRes.overlay ? hl.title : '',
              });
            }
          }
        }

        if (!pineRes.overlay && subPaneAnchorSeries) {
          nextSubPaneSeriesMap[customId] = subPaneAnchorSeries;
        }
        continue;
      }

      // Immediate fallback while async PineTS execution resolves on first frame
      const calc = calculateCustomIndicatorById(customId, uniqueCandles);
      if (!calc) continue;

      if (calc.overlay) {
        for (const plot of calc.plots) {
          const plotSeries = chart.addSeries(LineSeries, {
            color: plot.color,
            lineWidth: (plot.lineWidth as any) || 2,
            priceLineVisible: false,
          }, 0);
          plotSeries.setData(
            plot.points.map((pt) => ({
              time: pt.time as any,
              value: pt.value,
            }))
          );
        }
      } else if (customSubPaneIdx !== null) {
        actualCustomSubPaneUsed = true;
        for (const plot of calc.plots) {
          if (plot.type === 'histogram') {
            const histSubSeries = chart.addSeries(HistogramSeries, {
              priceLineVisible: false,
            }, customSubPaneIdx);
            histSubSeries.setData(
              plot.points.map((pt) => ({
                time: pt.time as any,
                value: pt.value,
                color: pt.color || plot.color,
              }))
            );
          } else {
            const lineSubSeries = chart.addSeries(LineSeries, {
              color: plot.color,
              lineWidth: (plot.lineWidth as any) || 2,
              priceLineVisible: false,
            }, customSubPaneIdx);
            lineSubSeries.setData(
              plot.points.map((pt) => ({
                time: pt.time as any,
                value: pt.value,
              }))
            );
          }
        }
      }
    }

    setSubPaneIndex(actualCustomSubPaneUsed ? customSubPaneIdx : null);

    // 8. Interactive Click-to-Place Horizontal S/R Line + Crosshair Legend Subscription + Right-Axis AutoScale Unlock
    chart.subscribeClick((param) => {
      if (activeDrawToolRef.current === 'hline' && param?.point) {
        const clickedPrice = mainSeries.coordinateToPrice(param.point.y);
        if (typeof clickedPrice === 'number' && Number.isFinite(clickedPrice)) {
          handleAddPriceLine(clickedPrice);
          setActiveDrawTool('crosshair');
        }
      }
    });

    const handlePointerDownAxis = (ev: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width > 120 && rect.right - ev.clientX <= 74) {
        setAutoScale(false);
      }
    };
    const handleDblClickAxis = (ev: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width > 120 && rect.right - ev.clientX <= 74) {
        setAutoScale(true);
      }
    };
    container.addEventListener('mousedown', handlePointerDownAxis);
    container.addEventListener('dblclick', handleDblClickAxis);

    chart.subscribeCrosshairMove((param) => {
      if (!param || !param.time || !param.seriesData) {
        setHoverData(null);
        return;
      }

      const candleVal = param.seriesData.get(mainSeries) as any;
      const volVal = param.seriesData.get(volumeSeries) as any;
      const macdVal = macdSeries ? (param.seriesData.get(macdSeries) as any) : undefined;
      const signalVal = signalSeries ? (param.seriesData.get(signalSeries) as any) : undefined;
      const histVal = histSeries ? (param.seriesData.get(histSeries) as any) : undefined;
      const rsiVal = rsiSeries ? (param.seriesData.get(rsiSeries) as any) : undefined;

      if (candleVal) {
        const isOpenHighLowClose = candleVal.open !== undefined;
        setHoverData({
          time: new Date((param.time as number) * 1000).toLocaleDateString(),
          open: isOpenHighLowClose ? candleVal.open : candleVal.value,
          high: isOpenHighLowClose ? candleVal.high : candleVal.value,
          low: isOpenHighLowClose ? candleVal.low : candleVal.value,
          close: isOpenHighLowClose ? candleVal.close : candleVal.value,
          volume: volVal?.value,
          macd: macdVal?.value,
          signal: signalVal?.value,
          hist: histVal?.value,
          rsi: rsiVal?.value,
        });
      }
    });

    // Allocate balanced proportional vertical stretch factors across created panes
    try {
      const panes = (chart as any).panes?.() || [];
      if (panes.length > 0) {
        if (panes[0] && typeof panes[0].setStretchFactor === 'function') {
          panes[0].setStretchFactor(isOfsActive || isQmxActive ? 4.8 : 4.6);
        }
        if (macdPaneIdx !== null && panes[macdPaneIdx]?.setStretchFactor) {
          panes[macdPaneIdx].setStretchFactor(1.05);
        }
        if (rsiPaneIdx !== null && panes[rsiPaneIdx]?.setStretchFactor) {
          panes[rsiPaneIdx].setStretchFactor(1.05);
        }
        if (actualCustomSubPaneUsed && customSubPaneIdx !== null && panes[customSubPaneIdx]?.setStretchFactor) {
          const hasStFlowSubPane = visibleCustomIndicatorIds.some((id) =>
            id.toLowerCase().includes('st-flow')
          );
          panes[customSubPaneIdx].setStretchFactor(hasStFlowSubPane ? 1.85 : 1.35);
        }
      }
    } catch {
      // ignore if unsupported
    }

    // Preserve user's visible logical scroll/zoom range across background data polls & overlay changes
    const viewportKey = `${symbol}:${timeframe}:${chartMode}`;
    chart.timeScale().applyOptions({
      rightOffset: isV12SuperTrendActive ? 34 : hasAnySuperTrendActive ? 18 : isOfsActive || isQmxActive ? 6 : 6,
    });
    let trackRangeReady = false;

    if (lastViewportKeyRef.current === viewportKey && savedLogicalRangeRef.current) {
      chart.timeScale().setVisibleLogicalRange(savedLogicalRangeRef.current);
      trackRangeReady = true;
    } else {
      lastViewportKeyRef.current = viewportKey;
      const isIntradayTf = timeframe === '1m' || timeframe === '5m' || timeframe === '15m' || timeframe === '1h';
      if ((isOfsActive || isQmxActive || isIntradayTf) && uniqueCandles.length > 42) {
        const visibleCount = isOfsActive || isQmxActive ? 46 : 120;
        chart.timeScale().setVisibleLogicalRange({
          from: Math.max(0, uniqueCandles.length - visibleCount),
          to: uniqueCandles.length + (isV12SuperTrendActive ? 34 : 6),
        });
      } else if (isV12SuperTrendActive && uniqueCandles.length > 90) {
        chart.timeScale().setVisibleLogicalRange({
          from: Math.max(0, uniqueCandles.length - 100),
          to: uniqueCandles.length + 34,
        });
      } else {
        chart.timeScale().fitContent();
      }
      savedLogicalRangeRef.current = chart.timeScale().getVisibleLogicalRange();
      trackRangeReady = true;
    }

    const handleLogicalRangeChange = () => {
      if (!trackRangeReady || !chartInstanceRef.current) return;
      const r = chartInstanceRef.current.timeScale().getVisibleLogicalRange();
      if (r && Number.isFinite(r.from) && Number.isFinite(r.to)) {
        savedLogicalRangeRef.current = { from: r.from, to: r.to };
      }
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(handleLogicalRangeChange);

    setChartApi(chart);
    setMainSeriesApi(mainSeries);
    setPineSubPaneSeriesMap(nextSubPaneSeriesMap);

    // Responsive Resizer (handles window resize, fullscreen toggle & HUD open/close container resize)
    const handleResize = () => {
      if (chartContainerRef.current && chartInstanceRef.current) {
        const cw = chartContainerRef.current.clientWidth;
        const ch = chartContainerRef.current.clientHeight;
        if (cw > 0 && ch > 80) {
          chartInstanceRef.current.applyOptions({
            width: cw,
            height: ch,
          });
        }
      }
    };
    const rafResizeId = requestAnimationFrame(handleResize);
    window.addEventListener('resize', handleResize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => handleResize());
      ro.observe(container);
    }

    return () => {
      cancelAnimationFrame(rafResizeId);
      window.removeEventListener('resize', handleResize);
      container.removeEventListener('mousedown', handlePointerDownAxis);
      container.removeEventListener('dblclick', handleDblClickAxis);
      if (ro) ro.disconnect();
      try {
        chart.timeScale().unsubscribeVisibleLogicalRangeChange(handleLogicalRangeChange);
      } catch {
        // ignore teardown
      }
      setChartApi(null);
      setMainSeriesApi(null);
      setSubPaneIndex(null);
      setupPriceLinesRef.current = null;
      setupMarkersPluginRef.current = null;
      customPriceLinesApiRef.current = [];
      fibPriceLinesRef.current = [];
      if (chartInstanceRef.current) {
        chartInstanceRef.current.remove();
        chartInstanceRef.current = null;
      }
    };
  }, [
    chartMode,
    candles,
    indicatorPoints,
    showLuxAlgoNWE,
    activeCustomIndicatorIds,
    visibleCustomIndicatorIds,
    pineResultsMap,
    candleStyle,
    collapsedPanes.macd,
    collapsedPanes.rsi,
    collapsedPanes.custom,
  ]);

  // Incremental Setup Overlays & Divergence Markers (avoids chart teardown)
  useEffect(() => {
    const series = mainSeriesApi;
    if (!series) return;

    if (setupPriceLinesRef.current) {
      for (const ln of [
        setupPriceLinesRef.current.trigger,
        setupPriceLinesRef.current.tp1,
        setupPriceLinesRef.current.tp2,
        setupPriceLinesRef.current.sl,
      ]) {
        try {
          series.removePriceLine(ln);
        } catch {
          // ignore
        }
      }
      setupPriceLinesRef.current = null;
    }

    if (setupMarkersPluginRef.current) {
      try {
        setupMarkersPluginRef.current.setMarkers?.([]);
      } catch {
        // ignore
      }
      setupMarkersPluginRef.current = null;
    }

    const lastClosePrice = effectiveChartCandles[effectiveChartCandles.length - 1]?.close ?? 0;
    const setupNearCurrentPrice =
      activeSetup &&
      lastClosePrice > 0 &&
      Math.abs(activeSetup.triggerPrice - lastClosePrice) / lastClosePrice <= 0.18;

    if (activeSetup && setupNearCurrentPrice) {
      const labels = resolveSetupPriceLineLabels({
        triggerPrice: activeSetup.triggerPrice,
        tp1: activeSetup.targets.tp1,
        tp2: activeSetup.targets.tp2,
        stopLoss: activeSetup.stopLoss,
        compact: hasSuperTrendRightHud,
      });

      const triggerLine = series.createPriceLine({
        price: activeSetup.triggerPrice,
        color: '#10b981',
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: labels.trigger,
      });

      const tp1Line = series.createPriceLine({
        price: activeSetup.targets.tp1,
        color: '#38bdf8',
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        axisLabelVisible: true,
        title: labels.tp1,
      });

      const tp2Line = series.createPriceLine({
        price: activeSetup.targets.tp2,
        color: '#f59e0b',
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: labels.tp2,
      });

      const slLine = series.createPriceLine({
        price: activeSetup.stopLoss,
        color: '#f43f5e',
        lineWidth: 2,
        lineStyle: LineStyle.Solid,
        axisLabelVisible: true,
        title: labels.stopLoss,
      });

      setupPriceLinesRef.current = {
        trigger: triggerLine,
        tp1: tp1Line,
        tp2: tp2Line,
        sl: slLine,
        setup: activeSetup,
      };

      const isBull = activeSetup.type.includes('BULLISH');
      const markers: any[] = [];
      if (activeSetup.points[0]) {
        const c = effectiveChartCandles[activeSetup.points[0].index];
        if (c) {
          markers.push({
            time: Math.floor(c.timestamp / 1000) as any,
            position: isBull ? 'belowBar' : 'aboveBar',
            color: '#38bdf8',
            shape: isBull ? 'arrowUp' : 'arrowDown',
            text: 'P1',
          });
        }
      }
      if (activeSetup.points[1]) {
        const c = effectiveChartCandles[activeSetup.points[1].index];
        if (c) {
          markers.push({
            time: Math.floor(c.timestamp / 1000) as any,
            position: isBull ? 'belowBar' : 'aboveBar',
            color: '#a855f7',
            shape: isBull ? 'arrowUp' : 'arrowDown',
            text: 'P2',
          });
        }
      }
      if (activeSetup.points[2]) {
        const c = effectiveChartCandles[activeSetup.points[2].index];
        if (c) {
          markers.push({
            time: Math.floor(c.timestamp / 1000) as any,
            position: isBull ? 'belowBar' : 'aboveBar',
            color: isBull ? '#10b981' : '#f43f5e',
            shape: isBull ? 'arrowUp' : 'arrowDown',
            text: 'P3: TRIGGER READY',
          });
        }
      }

      if (markers.length > 0) {
        try {
          setupMarkersPluginRef.current = createSeriesMarkers(series, markers);
        } catch (e) {
          console.warn('Series marker creation error:', e);
        }
      }
    }
  }, [mainSeriesApi, activeSetup, effectiveChartCandles, hasSuperTrendRightHud]);

  // Incremental Custom S/R PriceLines (avoids chart teardown on user drawings)
  useEffect(() => {
    const series = mainSeriesApi;
    if (!series) return;

    for (const ln of customPriceLinesApiRef.current) {
      try {
        series.removePriceLine(ln);
      } catch {
        // ignore
      }
    }
    customPriceLinesApiRef.current = [];

    for (const pl of customPriceLines) {
      try {
        const created = series.createPriceLine({
          price: pl.price,
          color: pl.color,
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: pl.label,
        });
        customPriceLinesApiRef.current.push(created);
      } catch {
        // ignore
      }
    }
  }, [mainSeriesApi, customPriceLines]);

  // Incremental Fibonacci Retracement Grid (avoids chart teardown)
  useEffect(() => {
    const series = mainSeriesApi;
    if (!series) return;

    for (const entry of fibPriceLinesRef.current) {
      try {
        series.removePriceLine(entry.line);
      } catch {
        // ignore
      }
    }
    fibPriceLinesRef.current = [];

    if (showFibOverlay && effectiveChartCandles.length > 0) {
      const highs = effectiveChartCandles.map((c) => c.high);
      const lows = effectiveChartCandles.map((c) => c.low);
      const maxH = Math.max(...highs);
      const minL = Math.min(...lows);
      const diff = maxH - minL;

      const fibLevels = [
        { ratio: 1.0, color: '#f43f5e', name: 'Fib 100%' },
        { ratio: 0.786, color: '#fb923c', name: 'Fib 78.6%' },
        { ratio: 0.618, color: '#f59e0b', name: 'Golden Pocket 61.8%' },
        { ratio: 0.5, color: '#eab308', name: 'Fib 50.0%' },
        { ratio: 0.382, color: '#38bdf8', name: 'Fib 38.2%' },
        { ratio: 0.236, color: '#10b981', name: 'Fib 23.6%' },
        { ratio: 0.0, color: '#10b981', name: 'Fib 0%' },
      ];

      for (const fib of fibLevels) {
        const p = minL + diff * fib.ratio;
        const line = series.createPriceLine({
          price: p,
          color: fib.color,
          lineWidth: fib.ratio === 0.618 ? 2 : 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: resolveFibPriceLineLabel(fib.name, p, hasSuperTrendRightHud),
        });
        fibPriceLinesRef.current.push({ line, name: fib.name, price: p });
      }
    }
  }, [mainSeriesApi, showFibOverlay, effectiveChartCandles, hasSuperTrendRightHud]);

  // Apply price scale mode (LIN / LOG / %) & autoScale dynamically without recreating chart or resetting scroll
  useEffect(() => {
    if (!chartInstanceRef.current) return;
    chartInstanceRef.current.priceScale('right').applyOptions({
      autoScale,
      mode:
        scaleMode === 'logarithmic'
          ? PriceScaleMode.Logarithmic
          : scaleMode === 'percentage'
          ? PriceScaleMode.Percentage
          : PriceScaleMode.Normal,
    });
  }, [scaleMode, autoScale]);

  // Smoothly resize existing chart instance after fullscreen/layout/telemetry transitions settle
  useEffect(() => {
    if (!chartInstanceRef.current || !chartContainerRef.current) return;
    const rafId = requestAnimationFrame(() => {
      if (chartInstanceRef.current && chartContainerRef.current) {
        const cw = chartContainerRef.current.clientWidth;
        const ch = chartContainerRef.current.clientHeight;
        if (cw > 0 && ch > 80) {
          chartInstanceRef.current.applyOptions({ width: cw, height: ch });
        }
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [isExpanded, telemetryOpen, activeCustomIndicatorIds.length]);

  // ============================================================================
  // RENDER VELA WORKSPACE (LUXALGO OPEN-SOURCE GITHUB ENGINE)
  // ============================================================================
  useEffect(() => {
    if (chartMode !== 'vela-workspace' || !velaWorkspaceRef.current || candles.length === 0) {
      return;
    }

    let workspace: any = null;
    let isMounted = true;

    async function initVelaWorkspace() {
      try {
        const { VelaWorkspace } = await import('@luxalgo/vela/workspace');
        if (!isMounted || !velaWorkspaceRef.current) return;

        velaWorkspaceRef.current.innerHTML = '';

        const toVelaBars = (arr: any[]) =>
          arr.map((c) => ({
            time: c.timestamp,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume,
          }));

        const ohlcvBars = toVelaBars(candles);

        const cellSymbols = ['SPY', 'QQQ', 'BTC-USD'];
        const extraBarsMap: Record<string, any[]> = {};

        if (velaLayout !== '1') {
          await Promise.all(
            cellSymbols.map(async (cellSym) => {
              if (cellSym === symbol) {
                extraBarsMap[cellSym] = ohlcvBars;
                return;
              }
              try {
                const resp = await fetchJsonSafe<{ candles?: any[] }>(
                  `/api/candles?symbol=${encodeURIComponent(cellSym)}&timeframe=${encodeURIComponent(timeframe)}`
                );
                extraBarsMap[cellSym] =
                  resp.ok && Array.isArray(resp.data?.candles) ? toVelaBars(resp.data.candles) : [];
              } catch {
                extraBarsMap[cellSym] = [];
              }
            })
          );
        }

        if (!isMounted || !velaWorkspaceRef.current) return;

        workspace = new VelaWorkspace(velaWorkspaceRef.current, {
          symbol: symbol,
          timeframe: timeframe === '1d' ? 'D' : timeframe.toUpperCase(),
          theme: 'dark',
          layout: velaLayout,
          data: ohlcvBars,
          cells: {
            c1: { symbol: symbol, data: ohlcvBars },
            c2: { symbol: 'SPY', data: extraBarsMap['SPY'] ?? [] },
            c3: { symbol: 'QQQ', data: extraBarsMap['QQQ'] ?? [] },
            c4: { symbol: 'BTC-USD', data: extraBarsMap['BTC-USD'] ?? [] },
          },
          drawingToolbar: true,
          live: false,
        });
      } catch (err) {
        console.warn('Vela Workspace initialization note:', err);
      }
    }

    initVelaWorkspace();

    return () => {
      isMounted = false;
      if (workspace && typeof workspace.destroy === 'function') {
        workspace.destroy();
      }
    };
  }, [chartMode, symbol, timeframe, velaLayout, candles]);

  // Current quote helper
  const currentCandle = candles[candles.length - 1];
  const prevCandle = candles[candles.length - 2];
  const lastIndicator = indicatorPoints[indicatorPoints.length - 1];
  const priceChange = currentCandle && prevCandle ? currentCandle.close - prevCandle.close : 0;
  const priceChangePct = prevCandle && prevCandle.close > 0 ? (priceChange / prevCandle.close) * 100 : 0;

  // Filtered indicators in modal
  const filteredIndicators = libraryIndicators.filter((ind) => {
    const matchesSearch =
      ind.name.toLowerCase().includes(indicatorSearch.toLowerCase()) ||
      ind.description.toLowerCase().includes(indicatorSearch.toLowerCase()) ||
      ind.author.toLowerCase().includes(indicatorSearch.toLowerCase());
    const matchesCategory = selectedCategory === 'All' || ind.category === selectedCategory;
    return matchesSearch && matchesCategory;
  });

  // Visible Pine Script results (both Pane 0 overlays and Pane 3 sub-panes) routed to universal canvas/table renderer
  const activePineOverlayResults = useMemo(
    () =>
      visibleCustomIndicatorIds
        .filter((id) => !isFlagshipCustomId(id))
        .map((id) => pineResultsMap[id])
        .filter((r): r is PineExecutionResult => Boolean(r && r.ok)),
    [visibleCustomIndicatorIds, pineResultsMap, libraryIndicators]
  );

  // Order Flow Strategy Report (full Auction + LTF + Footprint + Liquidity + Trade Engine)
  const ofsReport: OfsReport | null = useMemo(() => {
    if (!isOfsActive || uniqueChartCandles.length === 0) return null;
    return calculateOrderFlowStrategy(uniqueChartCandles, ltfCandles, { symbol, timeframe });
  }, [isOfsActive, uniqueChartCandles, ltfCandles, symbol, timeframe]);

  // Quantum Market X-Ray Report (Live Market Intelligence, Ribbon, Sweeps, Traps, Exhaustion, Targets)
  const qmxReport: QmxReport | null = useMemo(() => {
    if (!isQmxActive || uniqueChartCandles.length === 0) return null;
    return calculateQuantumMarketXray(uniqueChartCandles, { symbol, timeframe });
  }, [isQmxActive, uniqueChartCandles, symbol, timeframe]);

  // SuperTrend v9 PRO Report (Dynamic Green/Red Cloud, EMA 20/50/200, S/R Zones, MTF & Telemetry Table)
  const superTrendReport: SuperTrendProReport | null = useMemo(() => {
    if (!isSuperTrendActive || uniqueChartCandles.length === 0) return null;
    return calculateSuperTrendPro(uniqueChartCandles, { symbol, timeframe });
  }, [isSuperTrendActive, uniqueChartCandles, symbol, timeframe]);

  // SuperKumo MPro Report (Ichimoku Kumo, Supertrend, ADX Chop, S/R Zones, Trail Stop)
  const superKumoReport: SuperKumoReport | null = useMemo(() => {
    if (!isSuperKumoActive || uniqueChartCandles.length === 0) return null;
    return calculateSuperKumoMpro(uniqueChartCandles);
  }, [isSuperKumoActive, uniqueChartCandles]);

  // Volume Spike & Change Detector Pro Report (Buy/Sell split, Z-Score, Churn, Weekly/Monthly MTF Sentiment)
  const volumeSpikeReport: VolumeSpikeReport | null = useMemo(() => {
    if (!isVolumeSpikeActive || uniqueChartCandles.length === 0) return null;
    return calculateVolumeSpikeDetector(uniqueChartCandles);
  }, [isVolumeSpikeActive, uniqueChartCandles]);

  // Institutional Buy Zone & LVN Volume Gap Structural Context (Feature 2)
  const marketStructuralSummary: MarketStructuralSummary | null = useMemo(() => {
    if (uniqueChartCandles.length < 15) return null;
    return analyzeMarketStructuralContext({
      symbol,
      dailyCandles: uniqueChartCandles,
    });
  }, [symbol, uniqueChartCandles]);

  // NWE & SMC Context + Automated Chart & POC Structural Reading
  const nweResult = useMemo(() => {
    if (uniqueChartCandles.length < 5) return null;
    return calculateNadarayaWatsonEnvelope(uniqueChartCandles, 8.0, 2.5);
  }, [uniqueChartCandles]);

  const smcResult = useMemo(() => {
    if (uniqueChartCandles.length < 20) return null;
    return calculateSmartMoneyConcepts(uniqueChartCandles);
  }, [uniqueChartCandles]);

  const effectiveVolumeProfile = useMemo(() => {
    if (uniqueChartCandles.length === 0) return null;
    return (
      visibleVolumeProfile ||
      computeVolumeProfile(uniqueChartCandles, { rows: 48, valueAreaPct: 0.7 })
    );
  }, [visibleVolumeProfile, uniqueChartCandles]);

  const chartPocReading = useMemo(() => {
    return analyzeChartWithPoc({
      symbol,
      timeframe,
      candles: uniqueChartCandles,
      profile: effectiveVolumeProfile,
      indicatorPoints,
      activeSetup,
      nwe: nweResult,
      smc: smcResult,
    });
  }, [
    symbol,
    timeframe,
    uniqueChartCandles,
    effectiveVolumeProfile,
    indicatorPoints,
    activeSetup,
    nweResult,
    smcResult,
  ]);

  type ActiveIndicatorSummaryPill = {
    id: string;
    name: string;
    color: string;
    summaryValue?: string;
    summaryStatus: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
    isError?: boolean;
    isHidden: boolean;
  };

  // Calculate summary values for active indicators (Flagship + Any Imported Pine Script)
  const activeCustomSummaries: ActiveIndicatorSummaryPill[] = activeCustomIndicatorIds
    .map((id): ActiveIndicatorSummaryPill | null => {
      const isHidden = hiddenIndicatorIds.includes(id);
      const norm = id.toLowerCase();
      if (norm.includes('superkumo')) {
        const skRep = superKumoReport ?? calculateSuperKumoMpro(uniqueChartCandles);
        const d = skRep.dashboard;
        return {
          id,
          name: 'SuperKumo MPro',
          color: d.trend === 'UP' ? '#10b981' : '#f43f5e',
          summaryValue: `${d.trend} · ${d.lastSignalText}${d.trailStop !== null ? ` · Trail $${d.trailStop.toFixed(2)}` : ''}`,
          summaryStatus: d.trend === 'UP' ? 'BULLISH' : 'BEARISH',
          isHidden,
        };
      }
      if (norm.includes('volume-spike')) {
        const vsRep = volumeSpikeReport ?? calculateVolumeSpikeDetector(uniqueChartCandles);
        const d = vsRep.dashboard;
        const sign = d.mtfSentimentScore > 0 ? '+' : '';
        return {
          id,
          name: 'Volume Spike & Change Detector Pro',
          color: d.mtfSentimentScore >= 0 ? '#10b981' : '#f43f5e',
          summaryValue: `Sent ${sign}${d.mtfSentimentScore}/10 (${d.sentimentLabel}) · Z ${d.zScore.toFixed(2)}σ · Buy ${d.buyPct.toFixed(0)}%`,
          summaryStatus:
            d.mtfSentimentScore >= 2 ? 'BULLISH' : d.mtfSentimentScore <= -2 ? 'BEARISH' : 'NEUTRAL',
          isHidden,
        };
      }
      if (isLegacySuperTrendId(id)) {
        const stRep = superTrendReport ?? calculateSuperTrendPro(uniqueChartCandles, { symbol, timeframe });
        const d = stRep?.dashboard;
        if (d) {
          return {
            id,
            name: 'SuperTrend v9 PRO',
            color: d.isBull ? '#10b981' : '#ef4444',
            summaryValue: `${d.trendLabel} · RSI ${d.rsi.toFixed(1)} · ${d.emaOrderText}`,
            summaryStatus: d.isBull ? 'BULLISH' : 'BEARISH',
            isHidden,
          };
        }
      }
      if (norm.includes('ofs') || norm.includes('order-flow-strategy')) {
        const ofsSummary = calculateOrderFlowCustomIndicator(uniqueChartCandles, ltfCandles, symbol, timeframe);
        return {
          id,
          name: ofsSummary.name,
          color: ofsSummary.color,
          summaryValue: ofsSummary.summaryValue,
          summaryStatus: ofsSummary.summaryStatus ?? 'NEUTRAL',
          isHidden,
        };
      }
      if (norm.includes('qmx') || norm.includes('quantum')) {
        const rep = calculateQuantumMarketXray(uniqueChartCandles, { symbol, timeframe });
        const d = rep.dashboard;
        const matchInd = libraryIndicators.find((l) => l.id === id);
        return {
          id,
          name: matchInd?.name || 'QUANTUM MARKET X-RAY (QMX)',
          color: d.marketBias === 'Bullish' ? '#00FFA3' : '#FF2D55',
          summaryValue: `${d.phase} · Bull ${d.scores.bullishEvidencePct}% / Bear ${d.scores.bearishEvidencePct}%`,
          summaryStatus:
            d.marketBias === 'Bullish' ? 'BULLISH' : d.marketBias === 'Bearish' ? 'BEARISH' : 'NEUTRAL',
          isHidden,
        };
      }
      const matchInd = libraryIndicators.find((l) => l.id === id);
      if (matchInd && (matchInd.name.toLowerCase().includes('quantum') || matchInd.name.toLowerCase().includes('qmx'))) {
        const rep = calculateQuantumMarketXray(uniqueChartCandles, { symbol, timeframe });
        const d = rep.dashboard;
        return {
          id,
          name: matchInd.name,
          color: d.marketBias === 'Bullish' ? '#00FFA3' : '#FF2D55',
          summaryValue: `${d.phase} · Bull ${d.scores.bullishEvidencePct}% / Bear ${d.scores.bearishEvidencePct}%`,
          summaryStatus:
            d.marketBias === 'Bullish' ? 'BULLISH' : d.marketBias === 'Bearish' ? 'BEARISH' : 'NEUTRAL',
          isHidden,
        };
      }

      const pineRes = pineResultsMap[id];
      if (pineRes) {
        if (!pineRes.ok) {
          return {
            id,
            name: pineRes.name || matchInd?.name || id,
            color: '#f43f5e',
            summaryValue: `Error: ${(pineRes.error || 'Compilation failed').slice(0, 56)}`,
            summaryStatus: 'NEUTRAL',
            isError: true,
            isHidden,
          };
        }
        return {
          id,
          name: pineRes.name,
          color: pineRes.plots[0]?.color || '#38bdf8',
          summaryValue: pineRes.summaryValue,
          summaryStatus: pineRes.summaryStatus,
          isHidden,
        };
      }

      const fallback = calculateCustomIndicatorById(id, uniqueChartCandles);
      if (fallback) {
        return {
          id,
          name: fallback.name,
          color: fallback.color,
          summaryValue: fallback.summaryValue,
          summaryStatus: fallback.summaryStatus ?? 'NEUTRAL',
          isHidden,
        };
      }
      if (matchInd) {
        return {
          id,
          name: matchInd.name,
          color: '#38bdf8',
          summaryValue: 'Compiling Pine Script...',
          summaryStatus: 'NEUTRAL',
          isHidden,
        };
      }
      return null;
    })
    .filter((c): c is ActiveIndicatorSummaryPill => c !== null);

  // Handlers for inline Pine Script importer inside fx Indicators modal
  const handleTestInlinePine = async () => {
    if (!inlinePineCode.trim()) {
      setInlinePineError('Paste TradingView Pine Script code first.');
      return;
    }
    setInlinePineTesting(true);
    setInlinePineError(null);
    setInlinePineStatus(null);
    try {
      let testCandles = uniqueChartCandles;
      if (testCandles.length < 25) {
        const resCandles = await fetchJsonSafe<{ candles?: Candle[] }>(
          `/api/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&range=6mo`
        );
        if (resCandles.ok && Array.isArray(resCandles.data?.candles)) {
          testCandles = resCandles.data.candles;
        }
      }
      if (testCandles.length < 25) {
        setInlinePineStatus({
          valid: false,
          message: 'At least 25 live market candles are required to validate Pine Script.',
        });
        return;
      }
      const res = await executePineScriptIndicator(
        {
          id: 'inline-preview',
          name: inlinePineName.trim() || 'Custom Indicator',
          pineCode: inlinePineCode,
        },
        testCandles,
        { symbol, timeframe }
      );
      if (res.ok) {
        const parts = [
          res.overlay ? 'Overlay' : 'Sub-Pane',
          `${res.plots.length} plot(s)`,
          res.fills.length > 0 ? `${res.fills.length} fill(s)` : '',
          res.shapes.length > 0 ? `${res.shapes.length} signal(s)` : '',
          res.boxes.length > 0 ? `${res.boxes.length} box(es)` : '',
          res.tables.length > 0 ? `${res.tables.length} table(s)` : '',
          res.hlines.length > 0 ? `${res.hlines.length} hline(s)` : '',
        ].filter(Boolean);
        setInlinePineStatus({ valid: true, message: parts.join(' · ') });
      } else {
        setInlinePineStatus({ valid: false, message: res.error || 'Execution failed' });
      }
    } catch (e: any) {
      setInlinePineStatus({ valid: false, message: e?.message || 'Execution failed' });
    } finally {
      setInlinePineTesting(false);
    }
  };

  const handleImportInlinePine = (e: React.FormEvent) => {
    e.preventDefault();
    setInlinePineError(null);
    const res = importCustomPineIndicator(inlinePineCode, {
      name: inlinePineName.trim() || undefined,
      category: inlinePineCategory,
    });
    if (!res.success || !res.indicator) {
      setInlinePineError(res.error || 'Invalid Pine Script declaration.');
      return;
    }
    const nextLibrary = [res.indicator, ...libraryIndicators];
    setLibraryIndicators(nextLibrary);
    saveAllIndicators(nextLibrary);

    const nextActive = activeCustomIndicatorIds.includes(res.indicator.id)
      ? activeCustomIndicatorIds
      : [...activeCustomIndicatorIds, res.indicator.id];
    setActiveCustomIndicatorIds(nextActive);
    try {
      localStorage.setItem(ACTIVE_INDICATORS_STORAGE_KEY, JSON.stringify(nextActive));
    } catch {
      // ignore storage errors
    }

    setInlinePineCode('');
    setInlinePineName('');
    setInlinePineStatus(null);
    setInlinePineError(null);
    setShowInlineImporter(false);
  };

  // Fallback SVG logic
  const candleLows = candles.map((c) => c.low).filter((v) => typeof v === 'number' && !isNaN(v));
  const candleHighs = candles.map((c) => c.high).filter((v) => typeof v === 'number' && !isNaN(v));
  const rawMinPrice = candleLows.length > 0 ? Math.min(...candleLows) : 100;
  const rawMaxPrice = candleHighs.length > 0 ? Math.max(...candleHighs) : 200;
  const pricePadding = (rawMaxPrice - rawMinPrice) * 0.08 || 5;
  const fixedMinPrice = Math.max(0.01, rawMinPrice - pricePadding);
  const fixedMaxPrice = rawMaxPrice + pricePadding;
  const fixedPriceRange = fixedMaxPrice - fixedMinPrice || 1;

  const svgWidth = 840;
  const svgPriceHeight = 260;
  const svgPadX = 50;
  const getSvgX = (i: number) => svgPadX + (i / Math.max(1, candles.length - 1)) * (svgWidth - svgPadX * 2);
  const getSvgY = (p: number) =>
    svgPriceHeight - ((p - fixedMinPrice) / fixedPriceRange) * (svgPriceHeight - 40) - 20;

  // Measurement Ruler Stats (High to Low of active range)
  const rangeDeltaPrice = rawMaxPrice - rawMinPrice;
  const rangeDeltaPct = rawMinPrice > 0 ? (rangeDeltaPrice / rawMinPrice) * 100 : 0;

  const symUpper = symbol.trim().toUpperCase();
  const isBotQueued = queuedBotSymbols.includes(symUpper);
  const isBotEligible =
    isAlpacaEquityEligibleSymbol(symUpper) && Boolean(currentCandle?.close && currentCandle.close > 0);
  const botDirectionLabel: 'BULLISH' | 'BEARISH' = activeSetup
    ? activeSetup.type.includes('BEARISH')
      ? 'BEARISH'
      : 'BULLISH'
    : chartPocReading?.bias === 'BEARISH'
      ? 'BEARISH'
      : 'BULLISH';

  const handleToggleBotQueue = () => {
    if (!isBotEligible || !currentCandle) return;
    if (isBotQueued) {
      removeQueuedBotCandidate(symUpper);
      return;
    }
    enqueueBotCandidate({
      symbol: symUpper,
      direction: botDirectionLabel,
      source: 'CHART',
      setupType:
        activeSetup?.type || (chartPocReading ? `CHART_${chartPocReading.bias}` : 'CHART_SIGNAL'),
      qualityScore: activeSetup?.qualityScore ?? 75,
      currentPrice: currentCandle.close,
      atr: activeSetup
        ? Number((Math.abs(activeSetup.triggerPrice - activeSetup.stopLoss) / 1.2).toFixed(4))
        : undefined,
    });
  };

  const telemetryPanelCount =
    activePineOverlayResults.filter((r) => r.tables.length > 0).length +
    (isSuperTrendActive && superTrendReport ? 1 : 0) +
    (isOfsActive && ofsReport ? 1 : 0) +
    (isQmxActive && qmxReport ? 1 : 0);

  const hasCustomSubPane = visibleCustomIndicatorIds.some((id) => {
    if (id.toLowerCase().includes('volume-spike')) return true;
    const pine = pineResultsMap[id];
    if (pine && pine.ok) return !pine.overlay;
    const fb = calculateCustomIndicatorById(id, uniqueChartCandles);
    return Boolean(fb && !fb.overlay);
  });

  const legendBar = hoverData ?? (currentCandle
    ? {
        time: new Date(currentCandle.timestamp).toLocaleDateString(),
        open: currentCandle.open,
        high: currentCandle.high,
        low: currentCandle.low,
        close: currentCandle.close,
        volume: currentCandle.volume,
        macd: lastIndicator?.macd,
        rsi: lastIndicator?.rsi,
      }
    : null);

  return (
    <div
      className={
        isExpanded
          ? 'fixed inset-0 z-50 bg-zinc-950 p-2 w-screen h-[100dvh] overflow-hidden flex flex-col gap-2'
          : 'space-y-3 max-w-7xl mx-auto pb-8'
      }
    >
      {/* 1. COMPACT 2-ROW TOOLBAR (Navigation, Layers Menu, Density Presets, Saved Layouts, Feed Info & Telemetry) */}
      <ChartToolbar
        symbol={symbol}
        onSymbolChange={setSymbol}
        timeframe={timeframe}
        onTimeframeChange={setTimeframe}
        chartRange={chartRange}
        onChartRangeChange={setChartRange}
        candleStyle={candleStyle}
        onCandleStyleChange={setCandleStyle}
        scaleMode={scaleMode}
        onScaleModeChange={setScaleMode}
        autoScale={autoScale}
        onToggleAutoScale={() => setAutoScale((prev) => !prev)}
        chartMode={chartMode}
        onChartModeChange={setChartMode}
        velaLayout={velaLayout}
        onVelaLayoutChange={setVelaLayout}
        density={density}
        onDensityChange={setDensity}
        isExpanded={isExpanded}
        onToggleExpanded={() => setIsExpanded((prev) => !prev)}
        loading={loading}
        onRefresh={() => loadChartData()}
        activeIndicatorCount={activeCustomIndicatorIds.length}
        onOpenIndicatorsModal={() => setShowIndicatorModal(true)}
        showLuxAlgoNWE={showLuxAlgoNWE}
        onToggleLuxAlgoNWE={() => setShowLuxAlgoNWE((prev) => !prev)}
        isOfsActive={isOfsActive}
        onToggleOfs={() => toggleIndicator('ofs-order-flow-strategy-v6')}
        isQmxActive={isQmxActive}
        onToggleQmx={() => {
          const existingQmxId =
            activeCustomIndicatorIds.find(
              (id) => id.toLowerCase().includes('qmx') || id.toLowerCase().includes('quantum')
            ) ||
            libraryIndicators.find(
              (l) => l.name.toUpperCase().includes('QUANTUM') && activeCustomIndicatorIds.includes(l.id)
            )?.id ||
            libraryIndicators.find((l) => l.name.toUpperCase().includes('QUANTUM'))?.id ||
            'qmx-quantum-market-xray';
          toggleIndicator(existingQmxId);
        }}
        showVolumeProfile={showVolumeProfile}
        onToggleVolumeProfile={() => setShowVolumeProfile((prev) => !prev)}
        showInstitutionalZones={showInstitutionalZones}
        onToggleInstitutionalZones={() => {
          const next = !showInstitutionalZones;
          setShowInstitutionalZones(next);
          try {
            localStorage.setItem('stageledger_show_inst_zones', String(next));
          } catch {
            // ignore storage errors
          }
          if (next) setIsInstZonesHidden(false);
        }}
        showFloatingHud={showFloatingHud}
        onToggleFloatingHud={() => setShowFloatingHud((prev) => !prev)}
        hasAnyLayer={indicatorsVisibility.hasAnyLayer}
        allIndicatorsHidden={allIndicatorsHidden}
        onToggleAllIndicatorsEye={toggleAllIndicatorsEye}
        savedLayouts={savedLayouts}
        activeLayoutId={activeLayoutId}
        onApplySavedLayout={applySavedChartLayout}
        onSaveCurrentLayout={handleSaveCurrentLayout}
        onDeleteSavedLayout={handleDeleteSavedLayout}
        isBotEligible={isBotEligible}
        isBotQueued={isBotQueued}
        botDirectionLabel={botDirectionLabel}
        onToggleBotQueue={handleToggleBotQueue}
        telemetryOpen={telemetryOpen}
        onToggleTelemetryOpen={() => setTelemetryOpen((prev) => !prev)}
        telemetryPanelCount={telemetryPanelCount}
        currentCandle={currentCandle}
        priceChange={priceChange}
        priceChangePct={priceChangePct}
        feedMeta={feedMeta}
        bucharestTime={bucharestTime}
        marketTime={marketTime}
        autoRefresh={autoRefresh}
        onToggleAutoRefresh={() => setAutoRefresh(!autoRefresh)}
        countdown={countdown}
        onOpenDataAuthModal={() => setShowDataAuthModal(true)}
        activeSetup={activeSetup}
        activeDrawTool={activeDrawTool}
        customPriceLines={customPriceLines}
        onRemoveCustomPriceLine={(id) =>
          setCustomPriceLines((prev) => prev.filter((item) => item.id !== id))
        }
      />

      {/* 2. MAIN WORKSPACE GRID (Chart Studio + Docked Telemetry Drawer | Tabbed Right Rail) */}
      <div
        className={`grid grid-cols-1 ${
          isExpanded ? 'lg:grid-cols-1 flex-1 min-h-0 overflow-hidden' : 'lg:grid-cols-4'
        } gap-3`}
      >
        {/* Left/Center Chart Stage */}
        <div
          className={`${
            isExpanded ? 'col-span-1 h-full min-h-0 overflow-hidden p-1.5' : 'lg:col-span-3 p-2'
          } bg-zinc-900 border border-zinc-800 rounded-xl relative flex flex-col shadow-2xl`}
        >
          {/* Canvas Viewport + Left Drawing Bar + Docked Telemetry Inspector Drawer */}
          <div
            className={`relative ${
              isExpanded ? 'flex-1 min-h-0' : 'h-[calc(100vh-270px)] min-h-[480px] max-h-[630px]'
            } w-full rounded-lg overflow-hidden bg-zinc-950 border border-zinc-800/80 flex`}
          >
            {/* TRADINGVIEW-STYLE LEFT DRAWING TOOLBAR */}
            {chartMode === 'vela-pro' && (
              <div className="w-9 bg-zinc-900/90 border-r border-zinc-800 flex flex-col items-center py-2 space-y-1.5 z-10 select-none shrink-0">
                <button
                  type="button"
                  onClick={() => setActiveDrawTool('crosshair')}
                  className={`p-1.5 rounded hover:bg-zinc-800 transition ${
                    activeDrawTool === 'crosshair' ? 'bg-emerald-500/20 text-emerald-400' : 'text-zinc-400'
                  }`}
                  title="Crosshair Tool"
                >
                  <Crosshair className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (activeDrawTool === 'hline') {
                      handleAddPriceLine();
                      setActiveDrawTool('crosshair');
                    } else {
                      setActiveDrawTool('hline');
                    }
                  }}
                  className={`p-1.5 rounded hover:bg-zinc-800 transition ${
                    activeDrawTool === 'hline' ? 'bg-sky-500/20 text-sky-400' : 'text-zinc-400 hover:text-sky-400'
                  }`}
                  title="Horizontal S/R Ray — Click chart to place at price level (or click twice for spot price)"
                >
                  <Minus className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => setShowFibOverlay(!showFibOverlay)}
                  className={`p-1.5 rounded hover:bg-zinc-800 transition ${
                    showFibOverlay ? 'bg-amber-500/20 text-amber-400' : 'text-zinc-400'
                  }`}
                  title="Toggle Fibonacci Retracement Grid (0%, 23.6%, 38.2%, 50%, 61.8%, 78.6%, 100%)"
                >
                  <GitCommit className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => setShowRulerHUD(!showRulerHUD)}
                  className={`p-1.5 rounded hover:bg-zinc-800 transition ${
                    showRulerHUD ? 'bg-sky-500/20 text-sky-400' : 'text-zinc-400'
                  }`}
                  title="Toggle Range Measurement Ruler"
                >
                  <Ruler className="w-4 h-4" />
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (activeSetup && onOpenCalculator) {
                      onOpenCalculator(activeSetup);
                    }
                  }}
                  className="p-1.5 rounded hover:bg-zinc-800 text-zinc-400 hover:text-emerald-400 transition"
                  title="Long/Short Risk-Reward Calculator"
                >
                  <Target className="w-4 h-4" />
                </button>

                <div className="w-5 border-b border-zinc-800 my-1" />

                <button
                  type="button"
                  onClick={handleClearDrawings}
                  className="p-1.5 rounded hover:bg-rose-500/20 text-zinc-500 hover:text-rose-400 transition"
                  title="Clear All Custom S/R Lines & Drawings"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* CANVAS STAGE + ANCHORED TOP-LEFT LEGEND STACK + DOCKED TELEMETRY INSPECTOR */}
            <div className="flex-1 relative h-full min-h-0 flex min-w-0 overflow-hidden">
              <div
                className={`flex-1 relative h-full min-h-0 min-w-0 ${
                  activeDrawTool === 'hline' ? 'cursor-crosshair' : ''
                }`}
              >
                {chartMode === 'vela-pro' && (
                  <>
                    <div
                      ref={chartContainerRef}
                      data-testid="vela-chart-container"
                      className="w-full h-full min-h-0"
                    />

                    {/* TradingView-style Anchored Top-Left Legend Stack */}
                    <ChartLegendStack
                      symbol={symbol}
                      timeframe={timeframe}
                      barReadout={legendBar}
                      activeIndicators={activeCustomSummaries}
                      showInstitutionalZones={showInstitutionalZones}
                      isInstZonesHidden={isInstZonesHidden}
                      instZoneRangeLabel={
                        marketStructuralSummary?.institutionalBuyZone
                          ? `$${marketStructuralSummary.institutionalBuyZone.low.toFixed(2)}–$${marketStructuralSummary.institutionalBuyZone.high.toFixed(2)}`
                          : null
                      }
                      onToggleIndicatorVisibility={toggleIndicatorVisibility}
                      onRemoveIndicator={toggleIndicator}
                      onToggleInstZonesVisibility={() => setIsInstZonesHidden((prev) => !prev)}
                      onInspectIndicator={handleInspectIndicator}
                      configurableIndicatorIds={configurableIndicatorIds}
                      modifiedIndicatorIds={modifiedIndicatorIds}
                      onOpenIndicatorSettings={(id) => setSettingsModalIndicatorId(id)}
                      ofsToggles={ofsToggles}
                      onToggleOfsLayer={(key) =>
                        setOfsToggles((prev) => ({ ...prev, [key]: !prev[key] }))
                      }
                      qmxToggles={qmxToggles}
                      onToggleQmxLayer={(key) =>
                        setQmxToggles((prev) => ({ ...prev, [key]: !prev[key] }))
                      }
                      superTrendToggles={superTrendToggles}
                      onToggleSuperTrendLayer={(key) =>
                        setSuperTrendToggles((prev) => ({ ...prev, [key]: !prev[key] }))
                      }
                      reserveTopRightTable={
                        showFloatingHud &&
                        activePineOverlayResults.some(
                          (res) =>
                            res.ok &&
                            res.overlay &&
                            res.tables.some(
                              (tb) =>
                                !(tb.cells.length === 1 && (tb.cells[0]?.length ?? 0) >= 3) &&
                                !tb.position.toLowerCase().includes('left') &&
                                !tb.position.toLowerCase().includes('bottom')
                            )
                        )
                      }
                      onMeasuredRect={setLegendReservedRect}
                    />

                    {isOfsActive && ofsReport && (
                      <OrderFlowOverlay
                        chart={chartApi}
                        mainSeries={mainSeriesApi}
                        containerRef={chartContainerRef}
                        report={ofsReport}
                        toggles={ofsToggles}
                        onToggleLayer={(key) =>
                          setOfsToggles((prev) => ({ ...prev, [key]: !prev[key] }))
                        }
                        onHideOverlay={() => {
                          const ofsId = visibleCustomIndicatorIds.find(
                            (id) =>
                              id.toLowerCase().includes('ofs') ||
                              id.toLowerCase().includes('order-flow-strategy')
                          );
                          if (ofsId) toggleIndicatorVisibility(ofsId);
                        }}
                        showInlineOverlayControls={false}
                        reservedRects={reservedRects}
                      />
                    )}

                    {isQmxActive && qmxReport && (
                      <QuantumMarketXrayOverlay
                        chart={chartApi}
                        mainSeries={mainSeriesApi}
                        containerRef={chartContainerRef}
                        report={qmxReport}
                        toggles={qmxToggles}
                        onToggleLayer={(key) =>
                          setQmxToggles((prev) => ({ ...prev, [key]: !prev[key] }))
                        }
                        onHideOverlay={() => {
                          const qmxId = visibleCustomIndicatorIds.find((id) => {
                            const norm = id.toLowerCase();
                            if (norm.includes('qmx') || norm.includes('quantum')) return true;
                            const m = libraryIndicators.find((l) => l.id === id);
                            return Boolean(
                              m &&
                                (m.name.toLowerCase().includes('quantum') ||
                                  m.name.toLowerCase().includes('qmx'))
                            );
                          });
                          if (qmxId) toggleIndicatorVisibility(qmxId);
                        }}
                        showInlineOverlayControls={false}
                        reservedRects={reservedRects}
                      />
                    )}

                    {isSuperTrendActive && superTrendReport && (
                      <SuperTrendProOverlay
                        chart={chartApi}
                        mainSeries={mainSeriesApi}
                        containerRef={chartContainerRef}
                        report={superTrendReport}
                        toggles={superTrendToggles}
                        onToggleLayer={(key) =>
                          setSuperTrendToggles((prev) => ({ ...prev, [key]: !prev[key] }))
                        }
                        onHideOverlay={() => {
                          const stId = visibleCustomIndicatorIds.find(isLegacySuperTrendId);
                          if (stId) toggleIndicatorVisibility(stId);
                        }}
                        reservePriceLabelLane={hasRightEdgeSetupPriceLines}
                        density={density}
                        showFloatingHud={showFloatingHud}
                        showInlineOverlayControls={false}
                        reservedRects={reservedRects}
                      />
                    )}

                    <VolumeProfileOverlay
                      chart={chartApi}
                      mainSeries={mainSeriesApi}
                      containerRef={chartContainerRef}
                      candles={uniqueChartCandles}
                      visible={showVolumeProfile}
                      reservedRects={reservedRects}
                      rightPaddingPx={
                        hasSuperTrendRightHud
                          ? hasRightEdgeSetupPriceLines
                            ? 294
                            : 204
                          : hasRightEdgeSetupPriceLines
                            ? 104
                            : 12
                      }
                      onProfileUpdate={setVisibleVolumeProfile}
                    />

                    <StructuralZonesOverlay
                      chart={chartApi}
                      mainSeries={mainSeriesApi}
                      containerRef={chartContainerRef}
                      structural={marketStructuralSummary}
                      visible={indicatorsVisibility.instZonesVisible}
                      rightPaddingPx={
                        hasSuperTrendRightHud
                          ? hasRightEdgeSetupPriceLines
                            ? 294
                            : 204
                          : hasRightEdgeSetupPriceLines
                            ? 104
                            : 12
                      }
                    />

                    {isSuperKumoActive && superKumoReport && (
                      <SuperKumoOverlay
                        chart={chartApi}
                        mainSeries={mainSeriesApi}
                        containerRef={chartContainerRef}
                        report={superKumoReport}
                        visible={isSuperKumoActive}
                        rightPaddingPx={
                          hasSuperTrendRightHud
                            ? hasRightEdgeSetupPriceLines
                              ? 294
                              : 204
                            : hasRightEdgeSetupPriceLines
                              ? 104
                              : 12
                        }
                        density={density}
                        reservedRects={reservedRects}
                      />
                    )}

                    {activePineOverlayResults.length > 0 && (
                      <PineScriptOverlay
                        chart={chartApi}
                        mainSeries={mainSeriesApi}
                        containerRef={chartContainerRef}
                        results={activePineOverlayResults}
                        subPaneSeriesMap={pineSubPaneSeriesMap}
                        subPaneIndex={subPaneIndex}
                        density={density}
                        showFloatingHud={showFloatingHud}
                        reservedRects={reservedRects}
                      />
                    )}
                  </>
                )}

                {chartMode === 'vela-workspace' && (
                  <div className="w-full h-full flex flex-col">
                    <div
                      ref={velaWorkspaceRef}
                      className="w-full flex-1 bg-zinc-950 text-white"
                    />
                    <div className="px-2.5 py-1.5 bg-zinc-900 border-t border-zinc-800 text-[11px] text-zinc-400 flex items-center justify-between shrink-0">
                      <span>Multi-Chart Grid &bull; Layout: {velaLayout.toUpperCase()}</span>
                      <span className="text-zinc-500 font-mono">Yahoo v8 (10–20m delayed)</span>
                    </div>
                  </div>
                )}

                {chartMode === 'svg-fallback' && (
                  <div className="w-full overflow-x-auto p-2">
                    <svg
                      viewBox={`0 0 ${svgWidth} ${svgPriceHeight + 40}`}
                      className="w-full h-auto min-w-[700px] select-none font-mono"
                    >
                      <rect x="0" y="0" width={svgWidth} height={svgPriceHeight} fill="#09090b" rx="6" />
                      {candles.map((c, i) => {
                        const x = getSvgX(i);
                        const yOpen = getSvgY(c.open);
                        const yClose = getSvgY(c.close);
                        const yHigh = getSvgY(c.high);
                        const yLow = getSvgY(c.low);
                        const isGreen = c.close >= c.open;
                        return (
                          <g key={c.timestamp}>
                            <line
                              x1={x}
                              y1={yHigh}
                              x2={x}
                              y2={yLow}
                              stroke={isGreen ? '#10b981' : '#f43f5e'}
                              strokeWidth="1.2"
                            />
                            <rect
                              x={x - 3}
                              y={Math.min(yOpen, yClose)}
                              width="6"
                              height={Math.max(2, Math.abs(yClose - yOpen))}
                              fill={isGreen ? '#10b981' : '#f43f5e'}
                            />
                          </g>
                        );
                      })}
                    </svg>
                  </div>
                )}

                {/* RULER / MEASUREMENT HUD */}
                {showRulerHUD && (
                  <div className="absolute top-3 right-3 z-20 bg-zinc-950/95 border border-sky-500/40 p-2.5 rounded-lg text-xs font-mono shadow-xl backdrop-blur-md space-y-1">
                    <div className="flex items-center space-x-1.5 text-sky-400 font-bold border-b border-zinc-800 pb-1">
                      <Ruler className="w-3.5 h-3.5" />
                      <span>Range Measurement:</span>
                    </div>
                    <div className="flex justify-between gap-4 text-zinc-300 tabular-nums">
                      <span className="text-zinc-500">&Delta; Price:</span>
                      <span className="font-bold text-emerald-400">+${rangeDeltaPrice.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between gap-4 text-zinc-300 tabular-nums">
                      <span className="text-zinc-500">&Delta; %:</span>
                      <span className="font-bold text-emerald-400">+{rangeDeltaPct.toFixed(2)}%</span>
                    </div>
                    <div className="flex justify-between gap-4 text-zinc-300 tabular-nums">
                      <span className="text-zinc-500">Bars in view:</span>
                      <span className="font-bold text-white">{candles.length}</span>
                    </div>
                  </div>
                )}
              </div>

              {/* NON-BLOCKING RIGHT TELEMETRY INSPECTOR DRAWER */}
              {chartMode === 'vela-pro' && (
                <ChartTelemetryDrawer
                  isOpen={telemetryOpen}
                  onClose={() => setTelemetryOpen(false)}
                  activeTab={telemetryTab}
                  onSelectTab={setTelemetryTab}
                  pineResults={activePineOverlayResults}
                  superTrendReport={isSuperTrendActive ? superTrendReport : null}
                  ofsReport={isOfsActive ? ofsReport : null}
                  qmxReport={isQmxActive ? qmxReport : null}
                  showFloatingHud={showFloatingHud}
                  onToggleFloatingHud={() => setShowFloatingHud((prev) => !prev)}
                />
              )}
            </div>
          </div>

          {/* SLIM CHART CONTROL FOOTER (Sub-pane collapse chevrons, Zoom +/- / Fit & Apache-2.0 Vela attribution) */}
          {chartMode === 'vela-pro' && (
            <div className="mt-1.5 pt-1.5 border-t border-zinc-800/90 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400 shrink-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="toggle-pane-macd-btn"
                  onClick={() => setCollapsedPanes((p) => ({ ...p, macd: !p.macd }))}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded border text-[10.5px] font-mono transition ${
                    collapsedPanes.macd
                      ? 'bg-zinc-950 text-zinc-500 border-zinc-800 hover:text-zinc-300'
                      : 'bg-sky-500/15 text-sky-300 border-sky-500/40'
                  }`}
                  title={collapsedPanes.macd ? 'Show MACD pane' : 'Hide MACD pane'}
                >
                  <span>MACD</span>
                  {collapsedPanes.macd ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                </button>

                <button
                  type="button"
                  data-testid="toggle-pane-rsi-btn"
                  onClick={() => setCollapsedPanes((p) => ({ ...p, rsi: !p.rsi }))}
                  className={`flex items-center gap-1 px-2 py-0.5 rounded border text-[10.5px] font-mono transition ${
                    collapsedPanes.rsi
                      ? 'bg-zinc-950 text-zinc-500 border-zinc-800 hover:text-zinc-300'
                      : 'bg-purple-500/15 text-purple-300 border-purple-500/40'
                  }`}
                  title={collapsedPanes.rsi ? 'Show RSI pane' : 'Hide RSI pane'}
                >
                  <span>RSI</span>
                  {collapsedPanes.rsi ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                </button>

                {hasCustomSubPane && (
                  <button
                    type="button"
                    data-testid="toggle-pane-custom-btn"
                    onClick={() => setCollapsedPanes((p) => ({ ...p, custom: !p.custom }))}
                    className={`flex items-center gap-1 px-2 py-0.5 rounded border text-[10.5px] font-mono transition ${
                      collapsedPanes.custom
                        ? 'bg-zinc-950 text-zinc-500 border-zinc-800 hover:text-zinc-300'
                        : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                    }`}
                    title={collapsedPanes.custom ? 'Show lower oscillator sub-pane' : 'Hide lower oscillator sub-pane'}
                  >
                    <span>Sub-Pane</span>
                    {collapsedPanes.custom ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                  </button>
                )}

                <div className="flex items-center gap-0.5 pl-1 border-l border-zinc-800 ml-0.5">
                  <button
                    type="button"
                    onClick={handleZoomIn}
                    className="p-1 hover:bg-zinc-800 text-zinc-400 hover:text-white rounded transition"
                    title="Zoom In (+)"
                  >
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={handleZoomOut}
                    className="p-1 hover:bg-zinc-800 text-zinc-400 hover:text-white rounded transition"
                    title="Zoom Out (-)"
                  >
                    <ZoomOut className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={handleFitContent}
                    className="p-1 hover:bg-zinc-800 text-zinc-400 hover:text-white rounded transition"
                    title="Fit Content (Alt+R)"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="font-mono text-[10.5px] text-zinc-500 uppercase whitespace-nowrap">
                {candleStyle} &bull; {scaleMode} &bull; Vela Studio
              </div>
            </div>
          )}
        </div>

        {/* Right Col: Height-Bounded Tabbed Rail (Levels & POC | Setup & Read | SEC) */}
        {!isExpanded && (
          <ChartRightRail
            symbol={symbol}
            chartPocReading={chartPocReading}
            marketStructuralSummary={marketStructuralSummary}
            effectiveVolumeProfile={effectiveVolumeProfile}
            activeSetup={activeSetup}
            onOpenCalculator={onOpenCalculator}
            secData={secData}
            isSuperKumoActive={isSuperKumoActive}
            superKumoReport={superKumoReport}
            isVolumeSpikeActive={isVolumeSpikeActive}
            volumeSpikeReport={volumeSpikeReport}
          />
        )}
      </div>

      {/* 5. INDICATORS PICKER MODAL */}
      <IndicatorsPickerModal
        isOpen={showIndicatorModal}
        onClose={() => setShowIndicatorModal(false)}
        showInlineImporter={showInlineImporter}
        setShowInlineImporter={setShowInlineImporter}
        inlinePineCode={inlinePineCode}
        setInlinePineCode={setInlinePineCode}
        inlinePineName={inlinePineName}
        setInlinePineName={setInlinePineName}
        inlinePineCategory={inlinePineCategory}
        setInlinePineCategory={setInlinePineCategory}
        inlinePineTesting={inlinePineTesting}
        inlinePineError={inlinePineError}
        setInlinePineError={setInlinePineError}
        inlinePineStatus={inlinePineStatus}
        onTestInlinePine={handleTestInlinePine}
        onImportInlinePine={handleImportInlinePine}
        indicatorSearch={indicatorSearch}
        setIndicatorSearch={setIndicatorSearch}
        selectedCategory={selectedCategory}
        setSelectedCategory={setSelectedCategory}
        filteredIndicators={filteredIndicators}
        activeCustomIndicatorIds={activeCustomIndicatorIds}
        onToggleIndicator={toggleIndicator}
        configurableIndicatorIds={configurableIndicatorIds}
        onOpenIndicatorSettings={(id) => setSettingsModalIndicatorId(id)}
      />

      {/* 6. TRADINGVIEW-STYLE INDICATOR SETTINGS MODAL */}
      <IndicatorSettingsModal
        isOpen={Boolean(settingsModalIndicatorId)}
        indicatorId={settingsModalIndicatorId}
        indicatorName={
          libraryIndicators.find((l) => l.id === settingsModalIndicatorId)?.name ||
          settingsModalIndicatorId ||
          'Indicator'
        }
        inputs={
          settingsModalIndicatorId
            ? parsedInputsById.get(settingsModalIndicatorId) ?? []
            : []
        }
        values={
          settingsModalIndicatorId
            ? pineInputOverrides[settingsModalIndicatorId] ?? {}
            : {}
        }
        onChangeValue={handleChangePineInputValue}
        onResetDefaults={handleResetPineInputs}
        onClose={() => setSettingsModalIndicatorId(null)}
      />

      {/* 7. DATA AUTHENTICITY & VERIFICATION MODAL */}
      <DataAuthenticityModal
        isOpen={showDataAuthModal}
        onClose={() => setShowDataAuthModal(false)}
        feedMeta={feedMeta}
      />
    </div>
  );
};
