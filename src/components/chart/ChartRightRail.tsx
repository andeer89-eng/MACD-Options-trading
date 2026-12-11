import React, { useState } from 'react';
import { Calculator, FileText, Layers, Sliders } from 'lucide-react';
import { ChartPocReaderPanel } from './ChartPocReaderPanel';
import type { VolumeProfileResult, ChartPocReading } from '../../utils/volumeProfileEngine';
import type { MarketStructuralSummary } from '../../utils/marketStructuralContext';
import type { DivergenceSetup } from '../../utils/trullasStrategy';
import type { SuperKumoReport } from '../../utils/superKumoMpro';
import type { VolumeSpikeReport } from '../../utils/volumeSpikeDetector';

export type RightRailTab = 'levels' | 'setup' | 'sec';

interface ChartRightRailProps {
  symbol: string;
  chartPocReading: ChartPocReading | null;
  marketStructuralSummary: MarketStructuralSummary | null;
  effectiveVolumeProfile?: VolumeProfileResult | null;
  activeSetup: DivergenceSetup | null;
  onOpenCalculator?: (setup: DivergenceSetup) => void;
  secData: any;
  isSuperKumoActive: boolean;
  superKumoReport: SuperKumoReport | null;
  isVolumeSpikeActive: boolean;
  volumeSpikeReport: VolumeSpikeReport | null;
}

export const ChartRightRail: React.FC<ChartRightRailProps> = ({
  symbol,
  chartPocReading,
  marketStructuralSummary,
  activeSetup,
  onOpenCalculator,
  secData,
  isSuperKumoActive,
  superKumoReport,
  isVolumeSpikeActive,
  volumeSpikeReport,
}) => {
  const [activeTab, setActiveTab] = useState<RightRailTab>('levels');
  const filingsCount = secData?.available && Array.isArray(secData.filings) ? secData.filings.length : 0;

  return (
    <aside
      data-testid="chart-right-rail"
      className="flex flex-col h-[calc(100vh-216px)] min-h-[520px] max-h-[680px] bg-zinc-900 border border-zinc-800 rounded-xl shadow-xl overflow-hidden"
    >
      {/* Top Tab Switcher */}
      <div className="p-1 bg-zinc-950 border-b border-zinc-800 grid grid-cols-3 gap-1 shrink-0 text-[11px] font-semibold">
        <button
          type="button"
          data-testid="right-rail-tab-levels"
          onClick={() => setActiveTab('levels')}
          className={`px-2 py-1.5 rounded-lg whitespace-nowrap transition ${
            activeTab === 'levels'
              ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
              : 'text-zinc-400 hover:text-white border border-transparent'
          }`}
        >
          Levels &amp; POC
        </button>

        <button
          type="button"
          data-testid="right-rail-tab-setup"
          onClick={() => setActiveTab('setup')}
          className={`px-2 py-1.5 rounded-lg whitespace-nowrap transition flex items-center justify-center gap-1 ${
            activeTab === 'setup'
              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
              : 'text-zinc-400 hover:text-white border border-transparent'
          }`}
        >
          <span>Setup &amp; Read</span>
          {activeSetup && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
        </button>

        <button
          type="button"
          data-testid="right-rail-tab-sec"
          onClick={() => setActiveTab('sec')}
          className={`px-2 py-1.5 rounded-lg whitespace-nowrap transition flex items-center justify-center gap-1 ${
            activeTab === 'sec'
              ? 'bg-violet-500/20 text-violet-300 border border-violet-500/40'
              : 'text-zinc-400 hover:text-white border border-transparent'
          }`}
        >
          <span>SEC</span>
          {filingsCount > 0 && (
            <span className="text-[9.5px] font-mono tabular-nums bg-zinc-800 px-1 rounded text-violet-300">
              {filingsCount}
            </span>
          )}
        </button>
      </div>

      {/* Scrollable Tab Content */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
        {activeTab === 'levels' && (
          <div className="[&>div]:border-0 [&>div]:p-0 [&>div]:bg-transparent [&>div]:shadow-none">
            <ChartPocReaderPanel
              reading={chartPocReading}
              structuralReading={marketStructuralSummary}
              compactThesis
            />
          </div>
        )}

        {activeTab === 'setup' && (
          <div className="space-y-3">
            {activeSetup ? (
              <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-3.5 space-y-3">
                <div className="flex items-center justify-between pb-2 border-b border-zinc-800">
                  <div className="flex items-center gap-2">
                    <Sliders className="w-4 h-4 text-emerald-400" />
                    <span className="text-xs font-bold text-white tracking-wide">SETUP BLUEPRINT</span>
                  </div>
                  <span className="text-xs font-mono font-bold text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/30 tabular-nums">
                    Score: {activeSetup.qualityScore}%
                  </span>
                </div>

                <div className="space-y-1.5 text-xs font-mono tabular-nums">
                  <div className="flex justify-between items-center py-1 border-b border-zinc-800/60">
                    <span className="text-zinc-400 font-sans">Trigger (23.6%):</span>
                    <span className="text-emerald-400 font-bold">${activeSetup.triggerPrice.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between items-center py-1 border-b border-zinc-800/60">
                    <span className="text-zinc-400 font-sans">Stop Loss:</span>
                    <span className="text-rose-400 font-bold">${activeSetup.stopLoss.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between items-center py-1 border-b border-zinc-800/60">
                    <span className="text-zinc-400 font-sans">Target 1 (38.2%):</span>
                    <span className="text-sky-400 font-bold">${activeSetup.targets.tp1.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between items-center py-1 border-b border-zinc-800/60">
                    <span className="text-zinc-400 font-sans">Target 2 (61.8%):</span>
                    <span className="text-amber-400 font-bold">${activeSetup.targets.tp2.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between items-center py-1">
                    <span className="text-zinc-400 font-sans">Risk/Reward:</span>
                    <span className="text-white font-bold bg-zinc-800 px-2 py-0.5 rounded">
                      1 : {activeSetup.riskRewardRatio}
                    </span>
                  </div>
                </div>

                <div className="p-2.5 bg-zinc-900 rounded-lg border border-zinc-800/80 space-y-1 text-[11px]">
                  <div className="font-semibold text-zinc-200 flex items-center justify-between">
                    <span>3-Tranche Scaling:</span>
                    <span className="text-emerald-400 text-[10px] font-mono">33 / 33 / 34</span>
                  </div>
                  <div className="text-zinc-400 space-y-1">
                    <div className="flex items-start gap-1.5">
                      <span className="text-emerald-400 font-bold">1.</span>
                      <span>{activeSetup.scalingTranches.tranche1}</span>
                    </div>
                    <div className="flex items-start gap-1.5">
                      <span className="text-sky-400 font-bold">2.</span>
                      <span>{activeSetup.scalingTranches.tranche2}</span>
                    </div>
                    <div className="flex items-start gap-1.5">
                      <span className="text-amber-400 font-bold">3.</span>
                      <span>{activeSetup.scalingTranches.tranche3}</span>
                    </div>
                  </div>
                </div>

                {onOpenCalculator && (
                  <button
                    type="button"
                    onClick={() => onOpenCalculator(activeSetup)}
                    className="w-full py-2 bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-bold text-xs rounded-lg transition flex items-center justify-center gap-2"
                  >
                    <Calculator className="w-4 h-4" />
                    <span>Position Sizing Calculator</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="bg-zinc-950/60 border border-zinc-800 rounded-xl p-4 text-center text-xs text-zinc-400">
                <Layers className="w-7 h-7 text-zinc-600 mx-auto mb-2" />
                <div className="font-semibold text-white">No Divergence in Current Window</div>
                <p className="mt-1 text-zinc-500 leading-relaxed">
                  Switch timeframe (15m, 1h, 1d) or load an active setup from the Live Scanner tab.
                </p>
              </div>
            )}

            {isSuperKumoActive && superKumoReport && (
              <div
                data-testid="superkumo-hud-card"
                className="bg-zinc-950/90 border border-zinc-800 rounded-lg px-3 py-2.5 text-[11px] font-mono tabular-nums space-y-1.5"
              >
                <div className="flex items-center justify-between pb-1 border-b border-zinc-800/80">
                  <span className="font-bold text-zinc-200">SuperKumo MPro</span>
                  <span className={superKumoReport.dashboard.trend === 'UP' ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                    {superKumoReport.dashboard.trend} {superKumoReport.dashboard.trend === 'UP' ? '▲' : '▼'}
                  </span>
                </div>
                <div className="space-y-1 text-zinc-400">
                  <div className="flex justify-between gap-2">
                    <span>Last Signal:</span>
                    <span className="text-zinc-100 truncate">{superKumoReport.dashboard.lastSignalText}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>Trail Stop:</span>
                    <span className="text-zinc-100">
                      {superKumoReport.dashboard.trailStop !== null ? `$${superKumoReport.dashboard.trailStop.toFixed(2)}` : '—'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>Tenkan / Kijun:</span>
                    <span className="text-zinc-100">
                      ${superKumoReport.dashboard.tenkan.toFixed(2)} / ${superKumoReport.dashboard.kijun.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>ADX / Room:</span>
                    <span className={superKumoReport.dashboard.roomUpOk ? 'text-emerald-300' : 'text-amber-300'}>
                      {superKumoReport.dashboard.adx.toFixed(1)} · {superKumoReport.dashboard.roomUpOk ? 'Room OK' : 'Tight S/R'}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {isVolumeSpikeActive && volumeSpikeReport && (
              <div
                data-testid="volume-spike-hud-card"
                className="bg-zinc-950/90 border border-zinc-800 rounded-lg px-3 py-2.5 text-[11px] font-mono tabular-nums space-y-1.5"
              >
                <div className="flex items-center justify-between pb-1 border-b border-zinc-800/80">
                  <span className="font-bold text-zinc-200">Vol Spike &amp; Change Pro</span>
                  <span
                    className={`font-bold ${
                      volumeSpikeReport.dashboard.mtfSentimentScore >= 2
                        ? 'text-emerald-400'
                        : volumeSpikeReport.dashboard.mtfSentimentScore <= -2
                          ? 'text-rose-400'
                          : 'text-amber-300'
                    }`}
                  >
                    {volumeSpikeReport.dashboard.mtfSentimentScore > 0 ? '+' : ''}
                    {volumeSpikeReport.dashboard.mtfSentimentScore}/10 {volumeSpikeReport.dashboard.sentimentLabel}
                  </span>
                </div>
                <div className="space-y-1 text-zinc-400">
                  <div className="flex justify-between gap-2">
                    <span>Z-Score / MA:</span>
                    <span className={volumeSpikeReport.dashboard.isSpike ? 'text-amber-300 font-bold' : 'text-zinc-100'}>
                      {volumeSpikeReport.dashboard.zScore.toFixed(2)}σ ({volumeSpikeReport.dashboard.pctOfMa}% MA)
                      {volumeSpikeReport.dashboard.isChurn ? ' · CHURN' : ''}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>Buy / Sell:</span>
                    <span className="text-zinc-100">
                      <strong className="text-emerald-400">{volumeSpikeReport.dashboard.buyPct.toFixed(0)}%</strong>
                      {' / '}
                      <strong className="text-rose-400">{volumeSpikeReport.dashboard.sellPct.toFixed(0)}%</strong>
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>Wk / Mo Delta:</span>
                    <span className="text-zinc-100">
                      {volumeSpikeReport.dashboard.weekDeltaChgPct !== null
                        ? `${volumeSpikeReport.dashboard.weekDeltaChgPct >= 0 ? '+' : ''}${volumeSpikeReport.dashboard.weekDeltaChgPct.toFixed(0)}%`
                        : '—'}
                      {' / '}
                      {volumeSpikeReport.dashboard.monthDeltaChgPct !== null
                        ? `${volumeSpikeReport.dashboard.monthDeltaChgPct >= 0 ? '+' : ''}${volumeSpikeReport.dashboard.monthDeltaChgPct.toFixed(0)}%`
                        : '—'}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'sec' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between pb-2 border-b border-zinc-800">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-violet-400" />
                <span className="text-xs font-bold text-white">SEC EDGAR Filings</span>
              </div>
              <span className="text-[10px] text-zinc-500 font-mono">SEC REST API</span>
            </div>

            {secData && secData.available ? (
              <div className="space-y-2">
                <div className="text-xs text-zinc-300">
                  Issuer: <span className="text-white font-semibold">{secData.entityName || symbol}</span>
                </div>
                <div className="space-y-1.5">
                  {secData.filings.slice(0, 6).map((f: any, idx: number) => (
                    <div
                      key={idx}
                      className="p-2.5 rounded-lg bg-zinc-950 border border-zinc-800/80 text-[11px] flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <span className="font-bold text-violet-400">Form {f.form}</span>
                        <div className="text-zinc-400 text-[10px] truncate">{f.description}</div>
                      </div>
                      <span className="text-zinc-500 text-[10px] font-mono tabular-nums shrink-0">
                        {f.filingDate}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-xs text-zinc-400 leading-relaxed">
                SEC EDGAR filings are queried automatically for US stocks using official SEC CIK numbers.
              </p>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
