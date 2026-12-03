import React, { useState } from 'react';
import { PlayCircle, RotateCcw, ShieldCheck, AlertTriangle } from 'lucide-react';
import { auth } from '../lib/firebase';
import { buildFirebaseAuthHeaders } from '../utils/firebaseAuthHeaders';
import { fetchJsonSafe } from '../utils/safeFetchJson';

interface ReplayLeg {
  entryFillPrice: number | null;
  exitFillPrice: number | null;
  grossPnlDollars: number | null;
  commissionsDollars: number | null;
  slippageDollars: number | null;
  spreadCostDollars: number | null;
  netPnlDollars: number | null;
  netPnlPercentOfEntryPremium: number | null;
  barCloseUsed: boolean;
  executionBasis: string;
}

interface ReplayEvidence {
  recordId: string;
  capturedAt: string;
  feed: string;
  quoteStatus: string;
  quoteAgeMs: number | null;
  bid: number | null;
  ask: number | null;
}

interface ReplayResponse {
  status: 'FILLED' | 'INELIGIBLE';
  failureReason: string | null;
  provider?: string;
  note?: string;
  readOnly?: boolean;
  replay: ReplayLeg | null;
  entryEvidence: ReplayEvidence | null;
  exitEvidence: ReplayEvidence | null;
}

const OCC_PATTERN = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function toLocalInputValue(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultWindow(): { entryAt: string; exitAt: string } {
  const exit = new Date();
  exit.setDate(exit.getDate() - 1);
  exit.setHours(16, 0, 0, 0);
  const entry = new Date(exit);
  entry.setDate(entry.getDate() - 1);
  entry.setHours(10, 0, 0, 0);
  return { entryAt: toLocalInputValue(entry), exitAt: toLocalInputValue(exit) };
}

function money(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;
}

function price(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `$${value.toFixed(2)}`;
}

const inputClass =
  'mt-1 w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 font-mono focus:border-sky-500/60 focus:outline-none';

export const OptionsReplayPanel: React.FC = () => {
  const [initialWindow] = useState(defaultWindow);
  const [occSymbol, setOccSymbol] = useState('');
  const [entrySide, setEntrySide] = useState<'BUY' | 'SELL'>('BUY');
  const [contracts, setContracts] = useState('1');
  const [entryAt, setEntryAt] = useState(initialWindow.entryAt);
  const [exitAt, setExitAt] = useState(initialWindow.exitAt);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ReplayResponse | null>(null);

  const reset = () => {
    const window = defaultWindow();
    setOccSymbol('');
    setEntrySide('BUY');
    setContracts('1');
    setEntryAt(window.entryAt);
    setExitAt(window.exitAt);
    setError(null);
    setResult(null);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setResult(null);

    const occ = occSymbol.trim().toUpperCase();
    if (!OCC_PATTERN.test(occ)) {
      setError('Simbol OCC invalid. Exemplu: AAPL261218C00200000.');
      return;
    }
    const quantity = Number(contracts);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      setError('Numărul de contracte trebuie să fie un întreg între 1 și 100.');
      return;
    }
    const entryMs = Date.parse(entryAt);
    const exitMs = Date.parse(exitAt);
    if (!Number.isFinite(entryMs) || !Number.isFinite(exitMs) || entryMs >= exitMs) {
      setError('Fereastra entry/exit trebuie să fie validă, cu entry înainte de exit.');
      return;
    }
    if (exitMs > Date.now()) {
      setError('Exit nu poate fi în viitor.');
      return;
    }

    const user = auth.currentUser;
    if (!user) {
      setError('Autentificare Firebase necesară pentru replay.');
      return;
    }

    setLoading(true);
    try {
      const token = await user.getIdToken();
      const response = await fetchJsonSafe<ReplayResponse>('/api/research/options/replay', {
        method: 'POST',
        headers: buildFirebaseAuthHeaders(token, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          occSymbol: occ,
          entrySide,
          contracts: quantity,
          entryAt: new Date(entryMs).toISOString(),
          exitAt: new Date(exitMs).toISOString(),
        }),
      });
      if (!response.ok || !response.data) {
        throw new Error(response.error || `HTTP ${response.status} running the replay`);
      }
      setResult(response.data);
    } catch (err: any) {
      setError(err?.message || 'Replay-ul nu a putut fi rulat.');
    } finally {
      setLoading(false);
    }
  };

  const leg = result?.replay ?? null;

  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-md">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-zinc-800 pb-4">
        <div>
          <h3 className="text-base font-bold text-white font-mono flex items-center gap-2">
            <PlayCircle className="w-4 h-4 text-sky-400" />
            OPRA Historical Replay
          </h3>
          <p className="text-xs text-zinc-400 mt-0.5">
            Fills din bid/ask OPRA persistat, cu spread, slippage advers și comisioane. Read-only: nu trimite ordine și nu modifică poziții.
          </p>
        </div>
        <span className="text-[10px] px-2 py-0.5 rounded-full border border-sky-500/30 bg-sky-500/10 text-sky-300 font-mono shrink-0">
          QUOTE_BID_ASK · bar close: never
        </span>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="text-[10px] uppercase tracking-wider text-zinc-400 font-semibold sm:col-span-2 lg:col-span-2">
            Simbol OCC
            <input
              className={inputClass}
              value={occSymbol}
              onChange={(event) => setOccSymbol(event.target.value.toUpperCase())}
              placeholder="AAPL261218C00200000"
              spellCheck={false}
              aria-label="OCC option symbol"
            />
          </label>
          <label className="text-[10px] uppercase tracking-wider text-zinc-400 font-semibold">
            Entry side
            <select
              className={inputClass}
              value={entrySide}
              onChange={(event) => setEntrySide(event.target.value === 'SELL' ? 'SELL' : 'BUY')}
              aria-label="Replay entry side"
            >
              <option value="BUY">BUY (long)</option>
              <option value="SELL">SELL (short)</option>
            </select>
          </label>
          <label className="text-[10px] uppercase tracking-wider text-zinc-400 font-semibold">
            Contracte
            <input
              className={inputClass}
              type="number"
              min={1}
              max={100}
              step={1}
              value={contracts}
              onChange={(event) => setContracts(event.target.value)}
              aria-label="Replay contract count"
            />
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-[10px] uppercase tracking-wider text-zinc-400 font-semibold">
            Entry at (local)
            <input
              className={inputClass}
              type="datetime-local"
              value={entryAt}
              onChange={(event) => setEntryAt(event.target.value)}
              aria-label="Replay entry timestamp"
            />
          </label>
          <label className="text-[10px] uppercase tracking-wider text-zinc-400 font-semibold">
            Exit at (local)
            <input
              className={inputClass}
              type="datetime-local"
              value={exitAt}
              onChange={(event) => setExitAt(event.target.value)}
              aria-label="Replay exit timestamp"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-semibold text-white transition"
          >
            <PlayCircle className="w-3.5 h-3.5" />
            {loading ? 'Rulează…' : 'Rulează replay'}
          </button>
          <button
            type="button"
            onClick={reset}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 hover:border-zinc-600 text-xs font-semibold text-zinc-300 transition"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset
          </button>
          <span className="text-[10px] text-zinc-500 font-sans">
            Entry înainte de exit; exit nu poate fi în viitor.
          </span>
        </div>
      </form>

      {error && (
        <div className="p-3 rounded-xl bg-rose-950/20 border border-rose-500/30 text-xs text-rose-300 font-mono flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {result && (
        <div className="space-y-3 border-t border-zinc-800 pt-4">
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
            <span
              className={`px-2 py-0.5 rounded-full border font-bold ${
                result.status === 'FILLED'
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
              }`}
            >
              {result.status}
            </span>
            {result.failureReason && (
              <span className="text-amber-300">refuz: {result.failureReason}</span>
            )}
            {result.provider && <span className="text-zinc-500">{result.provider}</span>}
            <span className="inline-flex items-center gap-1 text-zinc-500">
              <ShieldCheck className="w-3.5 h-3.5" />
              read-only
            </span>
          </div>

          {leg && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono">
                <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-2.5">
                  <div className="text-[10px] text-zinc-500 uppercase font-sans">Entry fill</div>
                  <div className="text-sm text-zinc-100">{price(leg.entryFillPrice)}</div>
                </div>
                <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-2.5">
                  <div className="text-[10px] text-zinc-500 uppercase font-sans">Exit fill</div>
                  <div className="text-sm text-zinc-100">{price(leg.exitFillPrice)}</div>
                </div>
                <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-2.5">
                  <div className="text-[10px] text-zinc-500 uppercase font-sans">Gross P&L</div>
                  <div className="text-sm text-zinc-100">{money(leg.grossPnlDollars)}</div>
                </div>
                <div className="bg-zinc-950 border border-emerald-500/30 rounded-lg p-2.5">
                  <div className="text-[10px] text-zinc-500 uppercase font-sans">Net P&L</div>
                  <div className={`text-sm font-bold ${(leg.netPnlDollars ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                    {money(leg.netPnlDollars)}
                    {leg.netPnlPercentOfEntryPremium !== null && (
                      <span className="ml-1 text-[10px] text-zinc-400">
                        ({leg.netPnlPercentOfEntryPremium.toFixed(2)}%)
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px] text-zinc-400">
                <span>Commissions: <strong className="text-zinc-200">{money(leg.commissionsDollars)}</strong></span>
                <span>Slippage: <strong className="text-zinc-200">{money(leg.slippageDollars)}</strong></span>
                <span>Spread cost: <strong className="text-zinc-200">{money(leg.spreadCostDollars)}</strong></span>
                <span>Basis: <strong className="text-zinc-200">{leg.executionBasis}{leg.barCloseUsed ? ' (bar close!)' : ''}</strong></span>
              </div>

              <div className="grid gap-2 sm:grid-cols-2 font-mono text-[11px]">
                {[
                  { label: 'Entry evidence', evidence: result.entryEvidence },
                  { label: 'Exit evidence', evidence: result.exitEvidence },
                ].map(({ label, evidence }) => (
                  <div key={label} className="bg-zinc-950 border border-zinc-800 rounded-lg p-2.5 space-y-1">
                    <div className="text-[10px] text-zinc-500 uppercase font-sans">{label}</div>
                    {evidence ? (
                      <>
                        <div className="text-zinc-300">
                          {price(evidence.bid)} / {price(evidence.ask)} · {evidence.feed} · {evidence.quoteStatus}
                        </div>
                        <div className="text-zinc-500 break-all">
                          {evidence.recordId} @ {evidence.capturedAt}
                        </div>
                      </>
                    ) : (
                      <div className="text-amber-300">fără cotare eligibilă</div>
                    )}
                  </div>
                ))}
              </div>

              {result.note && (
                <p className="text-[10px] text-zinc-500 font-sans">{result.note}</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
