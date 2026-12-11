import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  BarChart2,
  BarChart3,
  Bookmark,
  Bot,
  Check,
  ChevronDown,
  Clock,
  Columns,
  Eye,
  EyeOff,
  Grid,
  Layers,
  Maximize2,
  Minimize2,
  PanelRight,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import { getCompanyName } from '../../data/sp500Universe';
import type { SavedChartLayout } from '../../utils/chartLayouts';
import type { ChartDensityMode } from '../../utils/chartOverlayPrimitives';
import type { Candle, DivergenceSetup } from '../../utils/trullasStrategy';
import type { FeedMetadata } from '../../hooks/useChartData';

export type CandleStyleOption = 'candles' | 'heikin-ashi' | 'hollow' | 'line' | 'area';

interface ChartToolbarProps {
  symbol: string;
  onSymbolChange: (next: string) => void;
  timeframe: string;
  onTimeframeChange: (tf: string) => void;
  chartRange: string;
  onChartRangeChange: (rg: string) => void;
  candleStyle: CandleStyleOption;
  onCandleStyleChange: (style: CandleStyleOption) => void;
  scaleMode: 'linear' | 'logarithmic' | 'percentage';
  onScaleModeChange: (mode: 'linear' | 'logarithmic' | 'percentage') => void;
  autoScale: boolean;
  onToggleAutoScale: () => void;
  chartMode: 'vela-pro' | 'vela-workspace' | 'svg-fallback';
  onChartModeChange: (mode: 'vela-pro' | 'vela-workspace' | 'svg-fallback') => void;
  velaLayout: '1' | '2h' | '2v' | '4';
  onVelaLayoutChange: (layout: '1' | '2h' | '2v' | '4') => void;
  density: ChartDensityMode;
  onDensityChange: (density: ChartDensityMode) => void;
  isExpanded: boolean;
  onToggleExpanded: () => void;
  loading: boolean;
  onRefresh: () => void;

  // Indicators & Layers
  activeIndicatorCount: number;
  onOpenIndicatorsModal: () => void;
  showLuxAlgoNWE: boolean;
  onToggleLuxAlgoNWE: () => void;
  isOfsActive: boolean;
  onToggleOfs: () => void;
  isQmxActive: boolean;
  onToggleQmx: () => void;
  showVolumeProfile: boolean;
  onToggleVolumeProfile: () => void;
  showInstitutionalZones: boolean;
  onToggleInstitutionalZones: () => void;
  showFloatingHud: boolean;
  onToggleFloatingHud: () => void;
  hasAnyLayer: boolean;
  allIndicatorsHidden: boolean;
  onToggleAllIndicatorsEye: () => void;

  // Saved Layouts
  savedLayouts: SavedChartLayout[];
  activeLayoutId: string;
  onApplySavedLayout: (layout: SavedChartLayout) => void;
  onSaveCurrentLayout: (name: string, targetId?: string) => void;
  onDeleteSavedLayout: (id: string) => void;

  // Bot Queue
  isBotEligible: boolean;
  isBotQueued: boolean;
  botDirectionLabel: 'BULLISH' | 'BEARISH';
  onToggleBotQueue: () => void;

  // Telemetry Drawer
  telemetryOpen: boolean;
  onToggleTelemetryOpen: () => void;
  telemetryPanelCount: number;

  // Live Quote & Clocks / Feed
  currentCandle?: Candle;
  priceChange: number;
  priceChangePct: number;
  feedMeta: FeedMetadata | null;
  bucharestTime: string;
  marketTime: string;
  autoRefresh: boolean;
  onToggleAutoRefresh: () => void;
  countdown: number;
  onOpenDataAuthModal: () => void;

  // Setup & Drawings status in Row 2
  activeSetup: DivergenceSetup | null;
  activeDrawTool: string | null;
  customPriceLines: Array<{ id: string; price: number; label: string; color: string }>;
  onRemoveCustomPriceLine: (id: string) => void;
}

const QUICK_SYMBOLS = ['SPY', 'QQQ', 'NVDA', 'AAPL', 'TSLA', 'MSFT', 'AMD', 'BTC-USD'];
const TIMEFRAMES = ['1m', '5m', '15m', '1h', '1d'];
const RANGES = ['1m', '3m', '6m', '1y', '2y', '5y', 'max'];

export const ChartToolbar: React.FC<ChartToolbarProps> = ({
  symbol,
  onSymbolChange,
  timeframe,
  onTimeframeChange,
  chartRange,
  onChartRangeChange,
  candleStyle,
  onCandleStyleChange,
  scaleMode,
  onScaleModeChange,
  autoScale,
  onToggleAutoScale,
  chartMode,
  onChartModeChange,
  velaLayout,
  onVelaLayoutChange,
  density,
  onDensityChange,
  isExpanded,
  onToggleExpanded,
  loading,
  onRefresh,
  activeIndicatorCount,
  onOpenIndicatorsModal,
  showLuxAlgoNWE,
  onToggleLuxAlgoNWE,
  isOfsActive,
  onToggleOfs,
  isQmxActive,
  onToggleQmx,
  showVolumeProfile,
  onToggleVolumeProfile,
  showInstitutionalZones,
  onToggleInstitutionalZones,
  showFloatingHud,
  onToggleFloatingHud,
  hasAnyLayer,
  allIndicatorsHidden,
  onToggleAllIndicatorsEye,
  savedLayouts,
  activeLayoutId,
  onApplySavedLayout,
  onSaveCurrentLayout,
  onDeleteSavedLayout,
  isBotEligible,
  isBotQueued,
  botDirectionLabel,
  onToggleBotQueue,
  telemetryOpen,
  onToggleTelemetryOpen,
  telemetryPanelCount,
  currentCandle,
  priceChange,
  priceChangePct,
  feedMeta,
  bucharestTime,
  marketTime,
  autoRefresh,
  onToggleAutoRefresh,
  countdown,
  onOpenDataAuthModal,
  activeSetup,
  activeDrawTool,
  customPriceLines,
  onRemoveCustomPriceLine,
}) => {
  const [showSymbolMenu, setShowSymbolMenu] = useState(false);
  const [showLayersMenu, setShowLayersMenu] = useState(false);
  const [showLayoutsMenu, setShowLayoutsMenu] = useState(false);
  const [showFeedMenu, setShowFeedMenu] = useState(false);
  const [showSaveLayoutInput, setShowSaveLayoutInput] = useState(false);
  const [saveLayoutNameInput, setSaveLayoutNameInput] = useState('');

  const symbolRef = useRef<HTMLDivElement>(null);
  const layersRef = useRef<HTMLDivElement>(null);
  const layoutsRef = useRef<HTMLDivElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (symbolRef.current && !symbolRef.current.contains(target)) setShowSymbolMenu(false);
      if (layersRef.current && !layersRef.current.contains(target)) setShowLayersMenu(false);
      if (layoutsRef.current && !layoutsRef.current.contains(target)) {
        setShowLayoutsMenu(false);
        setShowSaveLayoutInput(false);
      }
      if (feedRef.current && !feedRef.current.contains(target)) setShowFeedMenu(false);
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const activeLayerCount =
    Number(showLuxAlgoNWE) +
    Number(isOfsActive) +
    Number(isQmxActive) +
    Number(showVolumeProfile) +
    Number(showInstitutionalZones);

  const companyName = getCompanyName(symbol);
  const activeLayoutName =
    savedLayouts.find((l) => l.id === activeLayoutId)?.name || 'Layouts';

  return (
    <header
      data-testid="chart-toolbar"
      className="bg-zinc-900 border border-zinc-800 rounded-xl shadow-lg shrink-0 select-none"
    >
      {/* ROW 1: SYMBOL, LIVE PRICE, TIMEFRAME, RANGE, STYLE, SCALE, INDICATORS, LAYERS & FULLSCREEN */}
      <div className="px-2.5 py-1.5 flex flex-wrap xl:flex-nowrap items-center justify-between gap-2 border-b border-zinc-800/80">
        {/* Left Controls */}
        <div className="flex flex-wrap xl:flex-nowrap items-center gap-1.5 min-w-0">
          {/* Ticker Input + Quick-Pick Popover */}
          <div className="relative" ref={symbolRef}>
            <div className="flex items-center bg-zinc-950 border border-zinc-700 rounded-lg px-2 py-1 gap-1.5">
              <input
                type="text"
                aria-label="Chart Ticker Symbol"
                value={symbol}
                onChange={(e) => onSymbolChange(e.target.value.toUpperCase())}
                className="bg-transparent text-xs text-white font-mono font-bold w-14 uppercase focus:outline-none focus:text-emerald-400"
                placeholder="AAPL"
              />
              {companyName && (
                <span className="hidden 2xl:inline text-[11px] text-emerald-400 font-medium border-l border-zinc-800 pl-1.5 max-w-[110px] truncate">
                  {companyName}
                </span>
              )}
              <button
                type="button"
                onClick={() => setShowSymbolMenu((p) => !p)}
                className="p-0.5 text-zinc-400 hover:text-white rounded transition"
                title="Quick Watchlist Symbols"
                aria-label="Toggle quick watchlist symbols"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            </div>
            {showSymbolMenu && (
              <div className="absolute left-0 mt-1 w-44 bg-zinc-950 border border-zinc-800 rounded-lg shadow-2xl z-50 p-1.5 grid grid-cols-2 gap-1">
                {QUICK_SYMBOLS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => {
                      onSymbolChange(s);
                      setShowSymbolMenu(false);
                    }}
                    className={`px-2 py-1 rounded text-[11px] font-mono text-left whitespace-nowrap transition ${
                      symbol === s
                        ? 'bg-emerald-500/20 text-emerald-300 font-bold'
                        : 'text-zinc-300 hover:bg-zinc-800 hover:text-white'
                    }`}
                  >
                    {s}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Live Price Quote Readout */}
          {currentCandle && (
            <div className="hidden md:flex items-center gap-1.5 px-2 py-1 bg-zinc-950 border border-zinc-800 rounded-lg font-mono text-xs tabular-nums whitespace-nowrap">
              <span className="text-white font-bold">${currentCandle.close.toFixed(2)}</span>
              <span className={`text-[11px] font-semibold ${priceChange >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                {priceChange >= 0 ? '+' : ''}
                {priceChangePct.toFixed(2)}%
              </span>
            </div>
          )}

          {/* Timeframe Bar */}
          <div className="flex items-center bg-zinc-950 p-0.5 rounded-lg border border-zinc-800">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => onTimeframeChange(tf)}
                className={`px-2 py-0.5 text-[11px] font-mono font-semibold rounded whitespace-nowrap transition ${
                  timeframe === tf
                    ? 'bg-zinc-800 text-emerald-400 border border-zinc-700'
                    : 'text-zinc-400 hover:text-white border border-transparent'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          {/* History Range Select */}
          <select
            aria-label="History Range"
            value={chartRange}
            onChange={(e) => onChartRangeChange(e.target.value)}
            className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-[11px] font-mono font-semibold text-indigo-300 uppercase focus:outline-none focus:border-indigo-500"
            title="Historical Range"
          >
            {RANGES.map((rg) => (
              <option key={rg} value={rg}>
                {rg.toUpperCase()}
              </option>
            ))}
          </select>

          {/* Candle Style Select */}
          <select
            aria-label="Candle Style"
            value={candleStyle}
            onChange={(e) => onCandleStyleChange(e.target.value as CandleStyleOption)}
            className="bg-zinc-950 border border-zinc-800 rounded-lg px-2 py-1 text-[11px] font-medium text-zinc-200 focus:outline-none focus:border-emerald-500"
            title="Candle Style"
          >
            <option value="candles">Candles</option>
            <option value="heikin-ashi">Heikin-Ashi</option>
            <option value="hollow">Hollow</option>
            <option value="line">Line</option>
            <option value="area">Area</option>
          </select>

          {/* Scale Mode: LIN / LOG / % / A */}
          <div className="flex items-center bg-zinc-950 p-0.5 rounded-lg border border-zinc-800 text-[11px] font-mono">
            {(
              [
                ['linear', 'LIN'],
                ['logarithmic', 'LOG'],
                ['percentage', '%'],
              ] as const
            ).map(([modeKey, modeLabel]) => (
              <button
                key={modeKey}
                type="button"
                onClick={() => onScaleModeChange(modeKey)}
                className={`px-1.5 py-0.5 rounded font-bold whitespace-nowrap transition ${
                  scaleMode === modeKey
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                    : 'text-zinc-400 hover:text-white border border-transparent'
                }`}
                title={`Switch Price Scale to ${modeLabel}`}
              >
                {modeLabel}
              </button>
            ))}
            <button
              type="button"
              onClick={onToggleAutoScale}
              className={`ml-0.5 px-1.5 py-0.5 rounded font-bold whitespace-nowrap transition border ${
                autoScale
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                  : 'text-zinc-500 border-transparent hover:text-zinc-300'
              }`}
              title="Toggle Y-Axis AutoScale"
            >
              A
            </button>
          </div>

          {/* fx Indicators */}
          <button
            type="button"
            data-testid="fx-indicators-btn"
            onClick={onOpenIndicatorsModal}
            className="flex items-center gap-1.5 px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-bold whitespace-nowrap transition"
            title="Open Indicators & Pine Script Library"
          >
            <span className="font-serif italic font-bold">fx</span>
            <span>Indicators</span>
            {activeIndicatorCount > 0 && (
              <span className="bg-black/25 text-[10px] px-1.5 rounded font-mono tabular-nums">
                {activeIndicatorCount}
              </span>
            )}
          </button>

          {/* Layers Popover */}
          <div className="relative" ref={layersRef}>
            <button
              type="button"
              data-testid="chart-layers-btn"
              onClick={() => setShowLayersMenu((p) => !p)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold border whitespace-nowrap transition ${
                showLayersMenu
                  ? 'bg-sky-500/20 text-sky-300 border-sky-500/40'
                  : 'bg-zinc-950 text-zinc-200 border-zinc-700 hover:border-sky-500/40 hover:text-sky-300'
              }`}
              title="Toggle Overlay Layers & HUD Options"
            >
              <Layers className="w-3.5 h-3.5 text-sky-400" />
              <span>Layers</span>
              <span className="text-[10px] font-mono tabular-nums text-zinc-400">
                ({activeLayerCount})
              </span>
              <ChevronDown className="w-3 h-3 text-zinc-400" />
            </button>

            {showLayersMenu && (
              <div
                data-testid="chart-layers-menu"
                className="absolute left-0 mt-1.5 w-64 bg-zinc-950 border border-zinc-800 rounded-xl shadow-2xl z-50 p-2 space-y-1 text-xs"
              >
                <div className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                  Flagship Overlays
                </div>

                <button
                  type="button"
                  onClick={onToggleLuxAlgoNWE}
                  className="w-full flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-zinc-900 transition"
                >
                  <span className="flex items-center gap-2 text-zinc-200">
                    <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Kernel NWE Envelope</span>
                  </span>
                  <span className={`text-[10px] font-mono font-bold ${showLuxAlgoNWE ? 'text-emerald-400' : 'text-zinc-500'}`}>
                    {showLuxAlgoNWE ? 'ON' : 'OFF'}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="toggle-ofs-btn"
                  onClick={onToggleOfs}
                  className="w-full flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-zinc-900 transition"
                >
                  <span className="flex items-center gap-2 text-zinc-200">
                    <BarChart2 className="w-3.5 h-3.5 text-cyan-400" />
                    <span>Order Flow Strategy</span>
                  </span>
                  <span className={`text-[10px] font-mono font-bold ${isOfsActive ? 'text-cyan-300' : 'text-zinc-500'}`}>
                    {isOfsActive ? 'ON' : 'OFF'}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="toggle-qmx-btn"
                  onClick={onToggleQmx}
                  className="w-full flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-zinc-900 transition"
                >
                  <span className="flex items-center gap-2 text-zinc-200">
                    <Activity className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Quantum Market X-Ray</span>
                  </span>
                  <span className={`text-[10px] font-mono font-bold ${isQmxActive ? 'text-emerald-300' : 'text-zinc-500'}`}>
                    {isQmxActive ? 'ON' : 'OFF'}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="toggle-vp-btn"
                  onClick={onToggleVolumeProfile}
                  className="w-full flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-zinc-900 transition"
                >
                  <span className="flex items-center gap-2 text-zinc-200">
                    <BarChart3 className="w-3.5 h-3.5 text-amber-400" />
                    <span>Volume Profile (POC)</span>
                  </span>
                  <span className={`text-[10px] font-mono font-bold ${showVolumeProfile ? 'text-amber-300' : 'text-zinc-500'}`}>
                    {showVolumeProfile ? 'ON' : 'OFF'}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="toggle-inst-zones-btn"
                  onClick={onToggleInstitutionalZones}
                  className="w-full flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-zinc-900 transition"
                >
                  <span className="flex items-center gap-2 text-zinc-200">
                    <Layers className="w-3.5 h-3.5 text-sky-400" />
                    <span>Institutional Zones</span>
                  </span>
                  <span className={`text-[10px] font-mono font-bold ${showInstitutionalZones ? 'text-sky-300' : 'text-zinc-500'}`}>
                    {showInstitutionalZones ? 'ON' : 'OFF'}
                  </span>
                </button>

                <div className="my-1 border-t border-zinc-800" />

                <button
                  type="button"
                  data-testid="toggle-floating-hud-btn"
                  onClick={onToggleFloatingHud}
                  className="w-full flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-zinc-900 transition"
                  title="Opt-in to pin raw Pine/SuperTrend floating HUD tables directly over the canvas instead of the side Telemetry Drawer"
                >
                  <span className="text-zinc-300">Pin Floating HUD Tables</span>
                  <span className={`text-[10px] font-mono font-bold ${showFloatingHud ? 'text-amber-300' : 'text-zinc-500'}`}>
                    {showFloatingHud ? 'PINNED' : 'DRAWER'}
                  </span>
                </button>

                {hasAnyLayer && (
                  <button
                    type="button"
                    data-testid="toggle-all-indicators-bar-btn"
                    onClick={onToggleAllIndicatorsEye}
                    className="w-full flex items-center justify-between px-2 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-200 transition"
                  >
                    <span className="flex items-center gap-1.5">
                      {allIndicatorsHidden ? <EyeOff className="w-3.5 h-3.5 text-amber-400" /> : <Eye className="w-3.5 h-3.5 text-emerald-400" />}
                      <span>{allIndicatorsHidden ? 'Restore All Layers' : 'Clean Chart (Hide All)'}</span>
                    </span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right Controls Row 1: Mode, Bot Queue, Refresh, Feed, Fullscreen */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Studio / Multi-Grid Mode */}
          <div className="flex items-center bg-zinc-950 p-0.5 rounded-lg border border-zinc-800 text-[11px]">
            <button
              type="button"
              onClick={() => onChartModeChange('vela-pro')}
              className={`px-2 py-0.5 rounded font-semibold whitespace-nowrap transition ${
                chartMode === 'vela-pro'
                  ? 'bg-emerald-600 text-white'
                  : 'text-zinc-400 hover:text-white'
              }`}
              title="Single Chart Studio"
            >
              Studio
            </button>
            <button
              type="button"
              onClick={() => onChartModeChange('vela-workspace')}
              className={`px-2 py-0.5 rounded font-semibold whitespace-nowrap transition ${
                chartMode === 'vela-workspace'
                  ? 'bg-sky-600 text-white'
                  : 'text-zinc-400 hover:text-white'
              }`}
              title="Multi-Chart Grid Workspace"
            >
              Grid
            </button>
            {chartMode === 'vela-workspace' && (
              <div className="flex items-center gap-0.5 pl-1 border-l border-zinc-800 ml-1">
                <button
                  type="button"
                  onClick={() => onVelaLayoutChange('1')}
                  className={`p-1 rounded ${velaLayout === '1' ? 'bg-sky-500/20 text-sky-400' : 'text-zinc-400'}`}
                  title="Single Chart (1)"
                >
                  <Square className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onVelaLayoutChange('2h')}
                  className={`p-1 rounded ${velaLayout === '2h' ? 'bg-sky-500/20 text-sky-400' : 'text-zinc-400'}`}
                  title="Split Horizontal (2h)"
                >
                  <Columns className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => onVelaLayoutChange('4')}
                  className={`p-1 rounded ${velaLayout === '4' ? 'bg-sky-500/20 text-sky-400' : 'text-zinc-400'}`}
                  title="Quad Grid 2x2 (4)"
                >
                  <Grid className="w-3 h-3" />
                </button>
              </div>
            )}
          </div>

          {/* Bot Queue */}
          <button
            type="button"
            data-testid="chart-queue-bot-btn"
            disabled={!isBotEligible}
            onClick={onToggleBotQueue}
            className={`flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold border whitespace-nowrap transition disabled:opacity-40 disabled:cursor-not-allowed ${
              isBotQueued
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/25'
                : 'bg-zinc-950 text-zinc-200 border-zinc-700 hover:border-emerald-500/40 hover:text-emerald-300'
            }`}
            title={
              !isBotEligible
                ? 'Only US Equities/ETFs can be queued for Alpaca Paper Auto-Bot'
                : isBotQueued
                ? `${symbol} queued for Auto-Bot (click to remove)`
                : `Queue ${symbol} (${botDirectionLabel}) into Auto-Bot`
            }
          >
            {isBotQueued ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Bot className="w-3.5 h-3.5 text-emerald-400" />}
            <span>{isBotQueued ? 'Queued' : 'Bot'}</span>
          </button>

          {/* Refresh */}
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="p-1.5 bg-zinc-950 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 rounded-lg transition"
            title="Force reload latest quotes"
            aria-label="Refresh chart quotes"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>

          {/* Compact Feed & Clocks Trigger */}
          <div className="relative" ref={feedRef}>
            <button
              type="button"
              data-testid="chart-feed-info-btn"
              onClick={() => setShowFeedMenu((p) => !p)}
              className="flex items-center gap-1.5 px-2 py-1 bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 rounded-lg text-[11px] font-mono text-zinc-300 whitespace-nowrap transition"
              title="Feed Status, Clocks & Data Authenticity"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  feedMeta?.isLiveFeed ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              <span className="hidden 2xl:inline">
                {feedMeta?.isLiveFeed ? 'Yahoo 10–20m' : 'Feed'}
              </span>
              <span className="text-zinc-400 tabular-nums">
                {autoRefresh ? `${countdown}s` : 'Paused'}
              </span>
            </button>

            {showFeedMenu && (
              <div className="absolute right-0 mt-1.5 w-72 bg-zinc-950 border border-zinc-800 rounded-xl shadow-2xl z-50 p-3 space-y-2.5 text-xs">
                <div className="flex items-center justify-between pb-2 border-b border-zinc-800">
                  <span className="font-bold text-zinc-200">Market Feed Telemetry</span>
                  <button
                    type="button"
                    onClick={onToggleAutoRefresh}
                    className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold transition ${
                      autoRefresh
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                        : 'bg-zinc-800 text-zinc-400'
                    }`}
                  >
                    {autoRefresh ? `Auto: ${countdown}s` : 'Paused'}
                  </button>
                </div>
                <div className="space-y-1 font-mono text-[11px] text-zinc-400 tabular-nums">
                  <div className="flex justify-between">
                    <span>Venue:</span>
                    <span className="text-zinc-200 font-semibold">
                      {feedMeta?.exchange || (symbol.includes('BTC') ? 'Global Crypto' : 'NASDAQ / NYSE')}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="flex items-center gap-1">
                      <Clock className="w-3 h-3 text-amber-400" />
                      Bucharest:
                    </span>
                    <span className="text-white">{bucharestTime || '--:--:--'}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="flex items-center gap-1">
                      <Activity className="w-3 h-3 text-emerald-400" />
                      Wall St:
                    </span>
                    <span className="text-white">{marketTime || '--:--:--'}</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowFeedMenu(false);
                    onOpenDataAuthModal();
                  }}
                  className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 font-semibold transition"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Inspect Data Authenticity</span>
                </button>
              </div>
            )}
          </div>

          {/* Expand Fullscreen */}
          <button
            type="button"
            data-testid="chart-fullscreen-btn"
            onClick={onToggleExpanded}
            className={`p-1.5 rounded-lg border transition ${
              isExpanded
                ? 'bg-rose-500/20 text-rose-300 border-rose-500/40 hover:bg-rose-500/30'
                : 'bg-zinc-950 text-zinc-200 border-zinc-800 hover:bg-zinc-800 hover:text-white'
            }`}
            title={isExpanded ? 'Exit Fullscreen (Esc or F)' : 'Expand Fullscreen (F)'}
            aria-label={isExpanded ? 'Exit Fullscreen' : 'Expand Fullscreen'}
          >
            {isExpanded ? (
              <Minimize2 className="w-3.5 h-3.5 text-rose-400" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5 text-emerald-400" />
            )}
          </button>
        </div>
      </div>

      {/* ROW 2: SAVED LAYOUTS, DENSITY PRESET, CONSOLIDATED 4-PILLARS STATUS, DRAWINGS & TELEMETRY DRAWER */}
      <div className="px-2.5 py-1 flex flex-wrap xl:flex-nowrap items-center justify-between gap-2 bg-zinc-950/75 text-xs rounded-b-xl">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {/* Saved Layouts Dropdown */}
          <div className="relative" ref={layoutsRef}>
            <button
              type="button"
              data-testid="chart-layouts-btn"
              onClick={() => setShowLayoutsMenu((p) => !p)}
              className={`flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-semibold border whitespace-nowrap transition ${
                showLayoutsMenu
                  ? 'bg-sky-500/20 text-sky-300 border-sky-500/50'
                  : 'bg-zinc-900 text-zinc-200 border-zinc-800 hover:border-sky-500/40 hover:text-sky-300'
              }`}
              title="Switch or Save Chart Layouts"
            >
              <Bookmark className="w-3 h-3 text-sky-400" />
              <span className="max-w-[130px] truncate">{activeLayoutName}</span>
              <ChevronDown className="w-3 h-3 text-zinc-400" />
            </button>

            {showLayoutsMenu && (
              <div
                data-testid="chart-layouts-menu"
                className="absolute left-0 mt-1.5 w-80 bg-zinc-950 border border-zinc-800 rounded-xl shadow-2xl z-50 overflow-hidden"
              >
                <div className="px-3 py-2 border-b border-zinc-800 flex items-center justify-between bg-zinc-900/70">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-300">
                    Saved Chart Layouts
                  </span>
                  <button
                    type="button"
                    data-testid="open-save-layout-btn"
                    onClick={() => {
                      setShowSaveLayoutInput((prev) => !prev);
                      setSaveLayoutNameInput('');
                    }}
                    className="flex items-center gap-1 px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold transition"
                  >
                    <Save className="w-3 h-3" />
                    <span>Save Current</span>
                  </button>
                </div>

                {showSaveLayoutInput && (
                  <div className="p-2.5 border-b border-zinc-800 bg-zinc-900/40 flex items-center gap-1.5">
                    <input
                      type="text"
                      data-testid="save-layout-name-input"
                      placeholder="Layout name (e.g. My Setup)..."
                      value={saveLayoutNameInput}
                      onChange={(e) => setSaveLayoutNameInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && saveLayoutNameInput.trim()) {
                          onSaveCurrentLayout(saveLayoutNameInput);
                        }
                      }}
                      className="flex-1 px-2.5 py-1 bg-zinc-950 border border-zinc-700 rounded-md text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-sky-500"
                    />
                    <button
                      type="button"
                      data-testid="confirm-save-layout-btn"
                      disabled={!saveLayoutNameInput.trim()}
                      onClick={() => onSaveCurrentLayout(saveLayoutNameInput)}
                      className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-bold rounded-md transition"
                    >
                      Save
                    </button>
                  </div>
                )}

                <div className="max-h-64 overflow-y-auto divide-y divide-zinc-800/70">
                  {savedLayouts.map((layout) => {
                    const isCurrent = layout.id === activeLayoutId;
                    return (
                      <div
                        key={layout.id}
                        data-testid={`chart-layout-item-${layout.id}`}
                        className={`px-3 py-2 flex items-center justify-between gap-2 transition ${
                          isCurrent ? 'bg-sky-500/10' : 'hover:bg-zinc-900/80'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            onApplySavedLayout(layout);
                            setShowLayoutsMenu(false);
                            setShowSaveLayoutInput(false);
                          }}
                          className="flex-1 text-left min-w-0"
                        >
                          <div className="flex items-center gap-1.5">
                            {isCurrent && <Check className="w-3.5 h-3.5 text-sky-400 shrink-0" />}
                            <span className={`text-xs font-bold truncate ${isCurrent ? 'text-sky-300' : 'text-zinc-100'}`}>
                              {layout.name}
                            </span>
                            {layout.isBuiltIn && (
                              <span className="text-[9px] px-1.5 py-0.2 rounded bg-zinc-800 text-zinc-400 font-mono">
                                Preset
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-zinc-500 font-mono truncate mt-0.5">
                            {layout.activeIndicatorIds.length} indicators · {layout.candleStyle} · {layout.density || 'standard'}
                          </div>
                        </button>

                        {!layout.isBuiltIn && (
                          <button
                            type="button"
                            onClick={() => onDeleteSavedLayout(layout.id)}
                            className="p-1 text-zinc-500 hover:text-rose-400 rounded hover:bg-rose-500/10 transition"
                            title={`Delete layout ${layout.name}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Signal Density Preset Segmented Toggle */}
          <div
            className="flex items-center bg-zinc-900 p-0.5 rounded-md border border-zinc-800 text-[10.5px] font-mono"
            role="group"
            aria-label="Chart signal density preset"
          >
            {(
              [
                ['minimal', 'Minimal'],
                ['standard', 'Standard'],
                ['analysis', 'Analysis'],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                data-testid={`chart-density-${mode}`}
                onClick={() => onDensityChange(mode)}
                className={`px-2 py-0.5 rounded font-semibold whitespace-nowrap transition ${
                  density === mode
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                    : 'text-zinc-400 hover:text-white border border-transparent'
                }`}
                title={
                  mode === 'minimal'
                    ? 'Hide signal pills for a clean price chart'
                    : mode === 'standard'
                    ? 'Top high-conviction signals with zero overlap'
                    : 'Show full multi-layer signals'
                }
              >
                {label}
              </button>
            ))}
          </div>

          {/* Consolidated Single-Line Setup / 4-Pillars Status */}
          {activeSetup ? (
            <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums truncate">
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-bold border ${
                  activeSetup.type.includes('BULLISH')
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                    : 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                }`}
              >
                {activeSetup.type.includes('BULLISH') ? (
                  <TrendingUp className="w-3 h-3" />
                ) : (
                  <TrendingDown className="w-3 h-3" />
                )}
                <span>{activeSetup.type.replace('_', ' ')}</span>
              </span>
              <span className="text-zinc-400 hidden sm:inline">
                Score <strong className="text-emerald-400">{activeSetup.qualityScore}%</strong> · R:R 1:{activeSetup.riskRewardRatio}
              </span>
              <span className="text-zinc-500 hidden xl:inline">
                {activeSetup.points[0] ? `P1 $${activeSetup.points[0].price.toFixed(2)}` : ''}
                {activeSetup.points[1] ? ` → P2 $${activeSetup.points[1].price.toFixed(2)}` : ''}
                {activeSetup.points[2] ? ` → P3 $${activeSetup.points[2].price.toFixed(2)}` : ''}
              </span>
            </div>
          ) : (
            <span className="text-[11px] text-zinc-500 font-mono truncate hidden sm:inline">
              4-Pillars (MACD · RSI · Fib) · No active divergence on {symbol} ({timeframe})
            </span>
          )}

          {activeDrawTool === 'hline' && (
            <span className="px-2 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/40 text-[10.5px] font-semibold whitespace-nowrap">
              Click chart to place S/R line (Esc cancels)
            </span>
          )}

          {customPriceLines.slice(-2).map((pl) => (
            <button
              key={pl.id}
              type="button"
              onClick={() => onRemoveCustomPriceLine(pl.id)}
              className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 hover:bg-rose-500/20 hover:text-rose-300 text-[10px] font-mono flex items-center gap-1 whitespace-nowrap transition"
              title="Remove horizontal S/R line"
            >
              <span>{pl.label}</span>
              <X className="w-2.5 h-2.5" />
            </button>
          ))}
        </div>

        {/* Right Quick Controls: Clean Eye + Telemetry Drawer */}
        <div className="flex items-center gap-1.5 shrink-0">
          {hasAnyLayer && (
            <button
              type="button"
              data-testid="chart-clean-eye-btn"
              onClick={onToggleAllIndicatorsEye}
              className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold border whitespace-nowrap transition ${
                allIndicatorsHidden
                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                  : 'bg-zinc-900 text-zinc-300 border-zinc-800 hover:text-white'
              }`}
              title={allIndicatorsHidden ? 'Show all layers' : 'Clean Chart (hide all layers)'}
            >
              {allIndicatorsHidden ? (
                <EyeOff className="w-3 h-3 text-amber-300" />
              ) : (
                <Eye className="w-3 h-3 text-emerald-400" />
              )}
              <span>{allIndicatorsHidden ? 'Show All' : 'Clean Chart'}</span>
            </button>
          )}

          <button
            type="button"
            data-testid="toggle-telemetry-drawer-btn"
            onClick={onToggleTelemetryOpen}
            className={`flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-semibold border whitespace-nowrap transition ${
              telemetryOpen
                ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40'
                : 'bg-zinc-900 text-zinc-300 border-zinc-800 hover:border-cyan-500/40 hover:text-cyan-300'
            }`}
            title="Toggle side Telemetry Inspector Drawer (SuperTrend Matrix, ST Flow, Order Flow & QMX tables)"
          >
            <PanelRight className="w-3.5 h-3.5 text-cyan-400" />
            <span>Telemetry</span>
            {telemetryPanelCount > 0 && (
              <span className="font-mono text-[10px] tabular-nums bg-zinc-800 px-1 rounded text-zinc-200">
                {telemetryPanelCount}
              </span>
            )}
          </button>
        </div>
      </div>
    </header>
  );
};
