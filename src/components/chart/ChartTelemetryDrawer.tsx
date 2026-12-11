import React from 'react';
import { PanelRightClose, Pin, PinOff } from 'lucide-react';
import type { PineExecutionResult, PineTableObject } from '../../utils/pineScriptExecutor';
import type { SuperTrendProReport } from '../../utils/superTrendPro';
import type { OfsReport } from '../../utils/orderFlowStrategy';
import type { QmxReport } from '../../utils/quantumMarketXray';
import { OrderFlowHudPanel } from '../OrderFlowOverlay';
import { QuantumMarketXrayHudPanel } from '../QuantumMarketXrayOverlay';
import { formatOverlayPrice } from '../../utils/chartOverlayPrimitives';

export type TelemetryModuleKey = 'ofs' | 'qmx' | 'st9' | `pine:${string}`;

export interface TelemetryDrawerTab {
  key: TelemetryModuleKey;
  label: string;
}

interface ChartTelemetryDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  activeTab: TelemetryModuleKey;
  onSelectTab: (key: TelemetryModuleKey) => void;
  pineResults: PineExecutionResult[];
  superTrendReport: SuperTrendProReport | null;
  ofsReport: OfsReport | null;
  qmxReport: QmxReport | null;
  showFloatingHud: boolean;
  onToggleFloatingHud: () => void;
}

function PineTableView({ title, table }: { title: string; table: PineTableObject }) {
  const isHorizontalStrip = table.cells.length === 1 && (table.cells[0]?.length ?? 0) >= 3;

  if (isHorizontalStrip) {
    return (
      <div className="rounded-lg border border-zinc-800 bg-zinc-900/70 p-2 space-y-1.5">
        <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
          {title} — Signal Legend
        </div>
        <div className="flex flex-wrap gap-1">
          {table.cells[0].map((cell, idx) => (
            <span
              key={idx}
              style={{ color: cell.textColor, backgroundColor: cell.bgcolor }}
              className="px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold"
            >
              {cell.text}
            </span>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="telemetry-pine-table"
      className="rounded-lg border border-zinc-800 bg-zinc-900/60 overflow-hidden"
    >
      <div className="px-2.5 py-1.5 bg-zinc-900 border-b border-zinc-800 text-[10.5px] font-bold text-zinc-200 flex items-center justify-between">
        <span className="truncate">{title}</span>
        <span className="text-[9.5px] font-mono text-zinc-500">{table.cells.length} rows</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse font-mono text-[10px] tabular-nums">
          <tbody>
            {table.cells.map((row, rIdx) => (
              <tr key={rIdx} className="border-t border-zinc-800/70 first:border-t-0">
                {row.map((cell, cIdx) => (
                  <td
                    key={cIdx}
                    style={{
                      color: cell.textColor,
                      backgroundColor: cell.bgcolor,
                      textAlign: cell.textHalign,
                    }}
                    className="px-2 py-0.5 whitespace-nowrap leading-tight"
                  >
                    {cell.text}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export const ChartTelemetryDrawer: React.FC<ChartTelemetryDrawerProps> = ({
  isOpen,
  onClose,
  activeTab,
  onSelectTab,
  pineResults,
  superTrendReport,
  ofsReport,
  qmxReport,
  showFloatingHud,
  onToggleFloatingHud,
}) => {
  if (!isOpen) return null;

  const tabs: TelemetryDrawerTab[] = [];
  for (const res of pineResults) {
    if (res.ok && res.tables.length > 0) {
      tabs.push({
        key: `pine:${res.indicatorId}`,
        label: res.name.length > 16 ? `${res.name.slice(0, 14)}…` : res.name,
      });
    }
  }
  if (superTrendReport) {
    tabs.push({ key: 'st9', label: 'ST v9 PRO' });
  }
  if (ofsReport) {
    tabs.push({ key: 'ofs', label: 'Order Flow' });
  }
  if (qmxReport) {
    tabs.push({ key: 'qmx', label: 'Quantum QMX' });
  }

  const effectiveTab: TelemetryModuleKey | null =
    tabs.find((t) => t.key === activeTab)?.key ?? tabs[0]?.key ?? null;

  return (
    <aside
      data-testid="chart-telemetry-drawer"
      className="hidden md:flex flex-col w-[280px] shrink-0 h-full min-h-0 border-l border-zinc-800 bg-zinc-950 text-xs select-none overflow-hidden"
    >
      {/* Header */}
      <div className="px-2.5 py-2 border-b border-zinc-800 bg-zinc-900/90 flex items-center justify-between gap-2 shrink-0">
        <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-200 truncate">
          Telemetry Inspector
        </span>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onToggleFloatingHud}
            className={`p-1 rounded transition border text-[10px] ${
              showFloatingHud
                ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                : 'text-zinc-400 border-transparent hover:bg-zinc-800 hover:text-white'
            }`}
            title={
              showFloatingHud
                ? 'Unpin HUD tables from canvas (keep only inside drawer)'
                : 'Pin floating HUD tables onto canvas as well'
            }
            aria-label="Toggle floating HUD tables on canvas"
          >
            {showFloatingHud ? <Pin className="w-3.5 h-3.5" /> : <PinOff className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            data-testid="close-telemetry-drawer-btn"
            onClick={onClose}
            className="p-1 rounded text-zinc-400 hover:text-white hover:bg-zinc-800 transition"
            title="Close Telemetry Inspector"
            aria-label="Close Telemetry Inspector"
          >
            <PanelRightClose className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Module Tabs */}
      {tabs.length > 0 && (
        <div className="px-2 py-1.5 border-b border-zinc-800 bg-zinc-950 flex flex-wrap gap-1 shrink-0">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              data-testid={`telemetry-tab-${t.key}`}
              onClick={() => onSelectTab(t.key)}
              className={`px-2 py-0.5 rounded text-[10.5px] font-mono font-semibold whitespace-nowrap transition border ${
                effectiveTab === t.key
                  ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
                  : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      )}

      {/* Content */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        {!effectiveTab && (
          <div className="p-4 text-center text-zinc-500 text-xs leading-relaxed">
            No tabular indicator HUD is currently active. Enable SuperTrend v12 PRO, ST Flow, Order Flow, or Quantum QMX to inspect live metrics here without blocking candlesticks.
          </div>
        )}

        {effectiveTab && effectiveTab.startsWith('pine:') && (() => {
          const targetId = effectiveTab.slice(5);
          const res = pineResults.find((r) => r.indicatorId === targetId);
          if (!res) return null;
          return (
            <div className="p-2.5 space-y-2.5">
              <div className="px-2.5 py-2 rounded-lg bg-zinc-900 border border-zinc-800 space-y-1">
                <div className="text-[11px] font-bold text-white">{res.name}</div>
                <div className="text-[10.5px] font-mono text-zinc-400 tabular-nums">
                  {res.summaryValue}
                </div>
              </div>
              {res.tables.map((tbl, idx) => (
                <PineTableView key={idx} title={res.name} table={tbl} />
              ))}
            </div>
          );
        })()}

        {effectiveTab === 'st9' && superTrendReport && (() => {
          const d = superTrendReport.dashboard;
          return (
            <div className="p-2.5 space-y-2.5 font-mono text-[11px] tabular-nums">
              <div className="rounded-lg border border-zinc-800 bg-zinc-900/70 divide-y divide-zinc-800/80">
                <div className="px-2.5 py-1.5 font-bold text-zinc-100 flex justify-between">
                  <span>SuperTrend v9 PRO</span>
                  <span className="text-sky-300">{d.symbol}</span>
                </div>
                <div className="flex justify-between px-2.5 py-1.5">
                  <span className="text-zinc-400">Trend</span>
                  <span className={`font-bold ${d.isBull ? 'text-emerald-400' : 'text-rose-400'}`}>
                    {d.trendLabel}
                  </span>
                </div>
                <div className="flex justify-between px-2.5 py-1.5">
                  <span className="text-zinc-400">RSI</span>
                  <span className="text-zinc-100 font-semibold">{d.rsi.toFixed(1)}</span>
                </div>
                <div className="flex justify-between px-2.5 py-1.5">
                  <span className="text-zinc-400">Volume</span>
                  <span className="text-zinc-200">{d.volumeState}</span>
                </div>
                <div className="flex justify-between px-2.5 py-1.5">
                  <span className="text-zinc-400">EMAs</span>
                  <span className={d.emasAligned ? 'text-emerald-400 font-semibold' : 'text-amber-300 font-semibold'}>
                    {d.emaOrderText}
                  </span>
                </div>
                <div className="flex justify-between px-2.5 py-1.5">
                  <span className="text-sky-400">EMA 20</span>
                  <span className="text-sky-300 font-bold">${formatOverlayPrice(d.ema20, 4)}</span>
                </div>
                <div className="flex justify-between px-2.5 py-1.5">
                  <span className="text-amber-400">EMA 50</span>
                  <span className="text-amber-300 font-bold">${formatOverlayPrice(d.ema50, 4)}</span>
                </div>
                <div className="flex justify-between px-2.5 py-1.5">
                  <span className="text-zinc-300">EMA 200</span>
                  <span className="text-white font-bold">${formatOverlayPrice(d.ema200, 4)}</span>
                </div>
              </div>

              <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 divide-y divide-zinc-800/70 text-[10px]">
                <div className="px-2.5 py-1 font-bold text-zinc-300">Signals Legend</div>
                <div className="flex justify-between px-2.5 py-1"><span className="text-emerald-400">▲ Buy</span><span className="text-zinc-400">entry</span></div>
                <div className="flex justify-between px-2.5 py-1"><span className="text-amber-400">••</span><span className="text-zinc-400">score 2 (2/3)</span></div>
                <div className="flex justify-between px-2.5 py-1"><span className="text-emerald-400">•••</span><span className="text-zinc-400">score 3 (3/3)</span></div>
                <div className="flex justify-between px-2.5 py-1"><span className="text-amber-300">★ PRIME</span><span className="text-zinc-400">A+ confluence</span></div>
                <div className="flex justify-between px-2.5 py-1"><span className="text-sky-400">+ Sweep</span><span className="text-zinc-400">liquidity grab</span></div>
                <div className="flex justify-between px-2.5 py-1"><span className="text-amber-400">◆ Early</span><span className="text-zinc-400">buy forming</span></div>
                <div className="flex justify-between px-2.5 py-1"><span className="text-rose-400">◆ Weak</span><span className="text-zinc-400">top reversal</span></div>
              </div>
            </div>
          );
        })()}

        {effectiveTab === 'ofs' && ofsReport && (
          <div className="h-full [&>aside]:flex [&>aside]:w-full [&>aside]:border-l-0">
            <OrderFlowHudPanel report={ofsReport} />
          </div>
        )}

        {effectiveTab === 'qmx' && qmxReport && (
          <div className="h-full [&>aside]:flex [&>aside]:w-full [&>aside]:border-l-0">
            <QuantumMarketXrayHudPanel report={qmxReport} />
          </div>
        )}
      </div>
    </aside>
  );
};
