import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  PanelRight,
  Settings2,
  X,
} from 'lucide-react';
import type { OverlayRect } from '../../utils/chartOverlayPrimitives';
import type { OfsVisualToggles } from '../OrderFlowOverlay';
import type { QmxVisualToggles } from '../QuantumMarketXrayOverlay';
import type { SuperTrendVisualToggles } from '../SuperTrendProOverlay';

export interface ActiveIndicatorLegendItem {
  id: string;
  name: string;
  color: string;
  summaryValue?: string;
  summaryStatus: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  isError?: boolean;
  isHidden: boolean;
}

export interface HoverBarReadout {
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
}

interface ChartLegendStackProps {
  symbol: string;
  timeframe: string;
  barReadout: HoverBarReadout | null;
  activeIndicators: ActiveIndicatorLegendItem[];
  showInstitutionalZones: boolean;
  isInstZonesHidden: boolean;
  instZoneRangeLabel?: string | null;
  onToggleIndicatorVisibility: (id: string) => void;
  onRemoveIndicator: (id: string) => void;
  onToggleInstZonesVisibility: () => void;
  onInspectIndicator?: (indicatorId: string) => void;
  configurableIndicatorIds?: Set<string>;
  modifiedIndicatorIds?: Set<string>;
  onOpenIndicatorSettings?: (indicatorId: string) => void;

  // Sub-layer settings popovers for flagship overlays
  ofsToggles: OfsVisualToggles;
  onToggleOfsLayer: (key: keyof OfsVisualToggles) => void;
  qmxToggles: QmxVisualToggles;
  onToggleQmxLayer: (key: keyof QmxVisualToggles) => void;
  superTrendToggles: SuperTrendVisualToggles;
  onToggleSuperTrendLayer: (key: keyof SuperTrendVisualToggles) => void;
  reserveTopRightTable?: boolean;

  onMeasuredRect?: (rect: OverlayRect | null) => void;
}

function resolveSettingsKind(id: string, name: string): 'st9' | 'ofs' | 'qmx' | null {
  const norm = `${id} ${name}`.toLowerCase();
  if (norm.includes('ofs') || norm.includes('order-flow-strategy') || norm.includes('order flow')) {
    return 'ofs';
  }
  if (norm.includes('qmx') || norm.includes('quantum')) {
    return 'qmx';
  }
  if (norm.includes('supertrend-v9') || (norm.includes('supertrend') && !norm.includes('v12'))) {
    return 'st9';
  }
  return null;
}

export const ChartLegendStack: React.FC<ChartLegendStackProps> = ({
  symbol,
  timeframe,
  barReadout,
  activeIndicators,
  showInstitutionalZones,
  isInstZonesHidden,
  instZoneRangeLabel,
  onToggleIndicatorVisibility,
  onRemoveIndicator,
  onToggleInstZonesVisibility,
  onInspectIndicator,
  configurableIndicatorIds,
  modifiedIndicatorIds,
  onOpenIndicatorSettings,
  ofsToggles,
  onToggleOfsLayer,
  qmxToggles,
  onToggleQmxLayer,
  superTrendToggles,
  onToggleSuperTrendLayer,
  reserveTopRightTable = false,
  onMeasuredRect,
}) => {
  const stackRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [openSettingsId, setOpenSettingsId] = useState<string | null>(null);
  const lastRectRef = useRef<{ w: number; h: number } | null>(null);

  // Close inline sub-layer settings popover when clicking outside
  useEffect(() => {
    if (!openSettingsId) return;
    const handleDown = (e: MouseEvent) => {
      if (stackRef.current && !stackRef.current.contains(e.target as Node)) {
        setOpenSettingsId(null);
      }
    };
    document.addEventListener('mousedown', handleDown);
    return () => document.removeEventListener('mousedown', handleDown);
  }, [openSettingsId]);

  // Measure actual DOM footprint so canvas signal pills never collide with the Legend Stack
  useEffect(() => {
    if (!onMeasuredRect) return;
    const el = stackRef.current;
    if (!el) {
      onMeasuredRect(null);
      return;
    }

    const reportRect = () => {
      const target = stackRef.current;
      if (!target) return;
      const w = Math.ceil(target.offsetWidth);
      const h = Math.ceil(target.offsetHeight);
      if (
        lastRectRef.current &&
        Math.abs(lastRectRef.current.w - w) <= 1 &&
        Math.abs(lastRectRef.current.h - h) <= 1
      ) {
        return;
      }
      lastRectRef.current = { w, h };
      onMeasuredRect({
        leftX: 6,
        topY: 6,
        width: w + 8,
        height: h + 8,
      });
    };

    reportRect();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(reportRect);
      ro.observe(el);
    }
    return () => {
      if (ro) ro.disconnect();
      onMeasuredRect(null);
    };
  }, [onMeasuredRect, collapsed, activeIndicators.length, showInstitutionalZones, openSettingsId]);

  const barDeltaPct =
    barReadout?.open && barReadout.open > 0 && barReadout.close !== undefined
      ? ((barReadout.close - barReadout.open) / barReadout.open) * 100
      : 0;
  const barUp = (barReadout?.close ?? 0) >= (barReadout?.open ?? 0);

  const indicatorRowsCount = activeIndicators.length + (showInstitutionalZones ? 1 : 0);

  return (
    <div
      ref={stackRef}
      data-testid="chart-legend-stack"
      className={`absolute top-2 left-2 z-20 pointer-events-none flex flex-col gap-1 select-none ${
        reserveTopRightTable ? 'max-w-[calc(100%-244px)]' : 'max-w-[calc(100%-82px)]'
      }`}
    >
      {/* ROW 0: Live OHLCV + MACD + RSI Readout (TradingView-style top-left overlay strip) */}
      <div className="pointer-events-auto inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 px-2 py-1 rounded-md bg-zinc-950/78 backdrop-blur-sm border border-zinc-800/80 text-[11px] font-mono tabular-nums text-zinc-300 shadow-sm w-fit">
        {indicatorRowsCount > 0 && (
          <button
            type="button"
            onClick={() => setCollapsed((p) => !p)}
            className="p-0.5 rounded hover:bg-zinc-800 text-zinc-400 hover:text-white transition"
            title={collapsed ? `Show ${indicatorRowsCount} active indicator rows` : 'Collapse indicator rows'}
            aria-label={collapsed ? 'Expand legend indicator rows' : 'Collapse legend indicator rows'}
          >
            {collapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        )}
        <span className="text-emerald-400 font-bold">
          {symbol} · {timeframe}
        </span>
        {barReadout ? (
          <>
            {barReadout.time && <span className="text-zinc-500 hidden sm:inline">{barReadout.time}</span>}
            <span>
              O <strong className={barUp ? 'text-emerald-300' : 'text-rose-300'}>{barReadout.open?.toFixed(2)}</strong>
            </span>
            <span>
              H <strong className="text-emerald-400">{barReadout.high?.toFixed(2)}</strong>
            </span>
            <span>
              L <strong className="text-rose-400">{barReadout.low?.toFixed(2)}</strong>
            </span>
            <span>
              C <strong className={barUp ? 'text-emerald-300' : 'text-rose-300'}>{barReadout.close?.toFixed(2)}</strong>
            </span>
            <span className={`font-bold ${barUp ? 'text-emerald-400' : 'text-rose-400'}`}>
              {barDeltaPct >= 0 ? '+' : ''}
              {barDeltaPct.toFixed(2)}%
            </span>
            {barReadout.volume !== undefined && (
              <span className="hidden md:inline text-zinc-400">
                Vol <strong className="text-zinc-200">{(barReadout.volume / 1e6).toFixed(2)}M</strong>
              </span>
            )}
            {barReadout.macd !== undefined && (
              <span className="hidden lg:inline text-sky-400 font-semibold">
                MACD {barReadout.macd.toFixed(2)}
              </span>
            )}
            {barReadout.rsi !== undefined && (
              <span className="hidden lg:inline text-purple-400 font-semibold">
                RSI {barReadout.rsi.toFixed(1)}
              </span>
            )}
          </>
        ) : (
          <span className="text-zinc-500 italic">Loading bars...</span>
        )}
        {collapsed && indicatorRowsCount > 0 && (
          <span className="text-[10px] text-zinc-400 font-sans">
            +{indicatorRowsCount} active
          </span>
        )}
      </div>

      {/* ROWS 1..N: Active Indicators + Institutional Buy Zone */}
      {!collapsed &&
        activeIndicators.map((ind) => {
          const settingsKind = resolveSettingsKind(ind.id, ind.name);
          const isSettingsOpen = openSettingsId === ind.id;
          return (
            <div
              key={ind.id}
              data-testid={`active-indicator-pill-${ind.id}`}
              className="relative pointer-events-auto w-fit max-w-full"
            >
              <div
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[10.5px] font-mono backdrop-blur-sm transition ${
                  ind.isHidden
                    ? 'bg-zinc-950/60 border-zinc-800/70 text-zinc-500 opacity-75'
                    : ind.isError
                      ? 'bg-rose-950/75 border-rose-500/50 text-rose-200'
                      : 'bg-zinc-950/76 border-zinc-800/80 text-zinc-200'
                }`}
              >
                <span
                  className="w-2 h-2 rounded-sm shrink-0"
                  style={{ backgroundColor: ind.isHidden ? '#52525b' : ind.color }}
                />
                <span className={`font-sans font-semibold whitespace-nowrap ${ind.isHidden ? 'line-through text-zinc-500' : 'text-zinc-100'}`}>
                  {ind.name}
                </span>
                {ind.summaryValue && !ind.isHidden && (
                  <span
                    className={`hidden sm:inline truncate max-w-[260px] tabular-nums ${
                      ind.isError ? 'text-rose-300' : 'text-zinc-400'
                    }`}
                  >
                    {ind.summaryValue}
                  </span>
                )}
                <div className="flex items-center gap-0.5 pl-1 border-l border-zinc-800/80 shrink-0">
                  <button
                    type="button"
                    data-testid={`toggle-visibility-indicator-${ind.id}`}
                    onClick={() => onToggleIndicatorVisibility(ind.id)}
                    className={`p-0.5 rounded transition ${
                      ind.isHidden
                        ? 'text-amber-400 hover:text-emerald-300 hover:bg-zinc-800'
                        : 'text-zinc-400 hover:text-amber-300 hover:bg-zinc-800'
                    }`}
                    aria-label={`${ind.isHidden ? 'Show' : 'Hide'} ${ind.name}`}
                    title={`${ind.isHidden ? 'Show' : 'Hide'} ${ind.name}`}
                  >
                    {ind.isHidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                  </button>

                  {onInspectIndicator && (
                    <button
                      type="button"
                      data-testid={`inspect-telemetry-${ind.id}`}
                      onClick={() => onInspectIndicator(ind.id)}
                      className="p-0.5 rounded text-zinc-400 hover:text-cyan-300 hover:bg-zinc-800 transition"
                      aria-label={`Open telemetry drawer for ${ind.name}`}
                      title={`Inspect ${ind.name} Telemetry`}
                    >
                      <PanelRight className="w-3 h-3" />
                    </button>
                  )}

                  {configurableIndicatorIds?.has(ind.id) && onOpenIndicatorSettings ? (
                    <button
                      type="button"
                      data-testid={`indicator-settings-btn-${ind.id}`}
                      onClick={() => onOpenIndicatorSettings(ind.id)}
                      className={`p-0.5 rounded transition relative ${
                        modifiedIndicatorIds?.has(ind.id)
                          ? 'bg-sky-500/20 text-sky-300 hover:bg-sky-500/30'
                          : 'text-zinc-400 hover:text-white hover:bg-zinc-800'
                      }`}
                      aria-label={`Settings for ${ind.name}`}
                      title={`Settings for ${ind.name}`}
                    >
                      <Settings2 className="w-3 h-3" />
                      {modifiedIndicatorIds?.has(ind.id) && (
                        <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-sky-400" />
                      )}
                    </button>
                  ) : (
                    settingsKind && (
                      <button
                        type="button"
                        data-testid={`indicator-settings-btn-${ind.id}`}
                        onClick={() => setOpenSettingsId((prev) => (prev === ind.id ? null : ind.id))}
                        className={`p-0.5 rounded transition ${
                          isSettingsOpen
                            ? 'bg-sky-500/20 text-sky-300'
                            : 'text-zinc-400 hover:text-white hover:bg-zinc-800'
                        }`}
                        aria-label={`Sub-layer settings for ${ind.name}`}
                        title={`Toggle ${ind.name} sub-layers`}
                      >
                        <Settings2 className="w-3 h-3" />
                      </button>
                    )
                  )}

                  <button
                    type="button"
                    onClick={() => onRemoveIndicator(ind.id)}
                    className="p-0.5 rounded text-zinc-500 hover:text-rose-400 hover:bg-zinc-800 transition"
                    aria-label={`Remove ${ind.name}`}
                    title={`Remove ${ind.name}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              </div>

              {/* Inline Sub-Layer Settings Popover */}
              {isSettingsOpen && settingsKind === 'st9' && (
                <div className="mt-1 p-2 rounded-lg bg-zinc-950/95 border border-zinc-700 shadow-2xl flex flex-wrap gap-1 w-64 text-[10px] font-mono z-30">
                  {(
                    [
                      ['cloud', 'Cloud'],
                      ['emas', 'EMAs'],
                      ['zones', 'S·R'],
                      ['signals', 'Signals'],
                      ['mtf', 'MTF'],
                      ['table', 'Table'],
                      ['legend', 'Legend'],
                    ] as Array<[keyof SuperTrendVisualToggles, string]>
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => onToggleSuperTrendLayer(k)}
                      className={`px-1.5 py-0.5 rounded border transition ${
                        superTrendToggles[k]
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : 'bg-zinc-900 text-zinc-500 border-zinc-800 hover:text-zinc-300'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              )}

              {isSettingsOpen && settingsKind === 'ofs' && (
                <div className="mt-1 p-2 rounded-lg bg-zinc-950/95 border border-zinc-700 shadow-2xl flex flex-wrap gap-1 w-64 text-[10px] font-mono z-30">
                  {(
                    [
                      ['wave', 'Wave'],
                      ['valueArea', 'VA·POC'],
                      ['zone', 'Zone'],
                      ['footprint', 'Footprint'],
                      ['liquidity', 'Liq'],
                      ['inefficiency', 'Ineff'],
                      ['trades', 'Trades'],
                      ['hud', 'HUD'],
                    ] as Array<[keyof OfsVisualToggles, string]>
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => onToggleOfsLayer(k)}
                      className={`px-1.5 py-0.5 rounded border transition ${
                        ofsToggles[k]
                          ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
                          : 'bg-zinc-900 text-zinc-500 border-zinc-800 hover:text-zinc-300'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              )}

              {isSettingsOpen && settingsKind === 'qmx' && (
                <div className="mt-1 p-2 rounded-lg bg-zinc-950/95 border border-zinc-700 shadow-2xl flex flex-wrap gap-1 w-64 text-[10px] font-mono z-30">
                  {(
                    [
                      ['ribbon', 'Ribbon'],
                      ['zones', 'Zones'],
                      ['sweeps', 'Sweeps'],
                      ['traps', 'Traps'],
                      ['exhaustion', 'Exh'],
                      ['vacuums', 'Vacuum'],
                      ['targets', 'Targets'],
                      ['hud', 'HUD'],
                    ] as Array<[keyof QmxVisualToggles, string]>
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => onToggleQmxLayer(k)}
                      className={`px-1.5 py-0.5 rounded border transition ${
                        qmxToggles[k]
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : 'bg-zinc-900 text-zinc-500 border-zinc-800 hover:text-zinc-300'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}

      {!collapsed && showInstitutionalZones && (
        <div
          data-testid="active-indicator-pill-inst-zones"
          className={`pointer-events-auto inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[10.5px] font-mono backdrop-blur-sm w-fit transition ${
            isInstZonesHidden
              ? 'bg-zinc-950/60 border-zinc-800/70 text-zinc-500 opacity-75'
              : 'bg-zinc-950/76 border-sky-500/40 text-zinc-200'
          }`}
        >
          <span
            className="w-2 h-2 rounded-sm shrink-0"
            style={{ backgroundColor: isInstZonesHidden ? '#52525b' : '#38bdf8' }}
          />
          <span className={`font-sans font-semibold whitespace-nowrap ${isInstZonesHidden ? 'line-through text-zinc-500' : 'text-zinc-100'}`}>
            Inst Buy Zone &amp; Vol Gap
          </span>
          {!isInstZonesHidden && instZoneRangeLabel && (
            <span className="text-sky-300 font-semibold tabular-nums">{instZoneRangeLabel}</span>
          )}
          <button
            type="button"
            data-testid="toggle-visibility-inst-zones"
            onClick={onToggleInstZonesVisibility}
            className={`p-0.5 rounded ml-0.5 transition ${
              isInstZonesHidden
                ? 'text-amber-400 hover:text-emerald-300 hover:bg-zinc-800'
                : 'text-zinc-400 hover:text-amber-300 hover:bg-zinc-800'
            }`}
            aria-label={`${isInstZonesHidden ? 'Show' : 'Hide'} Institutional Buy Zone & Volume Gap`}
            title="Toggle Institutional Buy Zone visibility"
          >
            {isInstZonesHidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
          </button>
        </div>
      )}
    </div>
  );
};
