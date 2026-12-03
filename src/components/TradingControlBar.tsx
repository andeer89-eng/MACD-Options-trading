import React, { useCallback, useEffect, useState } from 'react';
import { ShieldAlert, ShieldCheck, Zap, RefreshCw, AlertTriangle } from 'lucide-react';
import { auth } from '../lib/firebase';
import { buildFirebaseAuthHeaders } from '../utils/firebaseAuthHeaders';
import { fetchJsonSafe } from '../utils/safeFetchJson';

export interface ServerTradingControlState {
  ownerId: string;
  stockBotEnabled: boolean;
  optionBotEnabled: boolean;
  killSwitchEnabled: boolean;
  version: number;
  updatedAt: string;
}

interface TradingControlBarProps {
  highlightBot: 'STOCK' | 'OPTION';
  isAlpacaConnected: boolean;
}

export const TradingControlBar: React.FC<TradingControlBarProps> = ({
  highlightBot,
  isAlpacaConnected,
}) => {
  const [control, setControl] = useState<ServerTradingControlState | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const fetchControl = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      await auth.authStateReady();
      const user = auth.currentUser;
      if (!user) {
        setControl(null);
        return;
      }
      const headers = buildFirebaseAuthHeaders(await user.getIdToken());
      const resp = await fetchJsonSafe<{ state?: ServerTradingControlState; error?: string }>(
        '/api/alpaca/trading-control',
        { headers },
      );
      if (!resp.ok || !resp.data?.state) {
        setErrorMsg(resp.error || 'Unable to load server trading-control status.');
        return;
      }
      setControl(resp.data.state);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load trading-control status.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isAlpacaConnected) {
      fetchControl();
    }
  }, [isAlpacaConnected, fetchControl]);

  const updateControl = async (patch: {
    stockBotEnabled?: boolean;
    optionBotEnabled?: boolean;
    killSwitchEnabled?: boolean;
  }) => {
    if (saving) return;
    setSaving(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      await auth.authStateReady();
      const user = auth.currentUser;
      if (!user) {
        setErrorMsg('Sign in with your authorized Firebase account to arm or disarm server bots.');
        return;
      }
      const headers = buildFirebaseAuthHeaders(await user.getIdToken(), {
        'Content-Type': 'application/json',
      });

      const current = control || (
        await fetchJsonSafe<{ state?: ServerTradingControlState }>('/api/alpaca/trading-control', { headers })
      ).data?.state;

      if (!current) {
        setErrorMsg('Server trading-control state unavailable.');
        return;
      }

      const nextStock = patch.stockBotEnabled ?? current.stockBotEnabled;
      const nextOption = patch.optionBotEnabled ?? current.optionBotEnabled;
      const nextKillSwitch = patch.killSwitchEnabled ?? current.killSwitchEnabled;

      const resp = await fetchJsonSafe<{ state?: ServerTradingControlState; error?: string; code?: string }>(
        '/api/alpaca/trading-control',
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            stockBotEnabled: nextStock,
            optionBotEnabled: nextOption,
            killSwitchEnabled: nextKillSwitch,
            expectedVersion: current.version,
            ...(nextStock || nextOption ? { confirmArm: 'ARM' } : {}),
          }),
          retryOnHtml: false,
        },
      );

      if (resp.status === 409) {
        await fetchControl();
        setErrorMsg('Control version changed on server; refreshed latest state. Click again to apply.');
        return;
      }

      if (!resp.ok || !resp.data?.state) {
        setErrorMsg(resp.error || `Failed to update trading control (HTTP ${resp.status}).`);
        return;
      }

      setControl(resp.data.state);
      const activeBotArmed = highlightBot === 'STOCK' ? resp.data.state.stockBotEnabled : resp.data.state.optionBotEnabled;
      if (resp.data.state.killSwitchEnabled) {
        setFeedback('Kill Switch ACTIVE: all new order entries are halted server-side.');
      } else if (activeBotArmed) {
        setFeedback(`${highlightBot === 'STOCK' ? 'Stocks' : 'Options'} Auto-Bot ARMED on server (v${resp.data.state.version}).`);
      } else {
        setFeedback(`${highlightBot === 'STOCK' ? 'Stocks' : 'Options'} Auto-Bot disarmed (manual orders unaffected).`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update server trading control.');
    } finally {
      setSaving(false);
    }
  };

  if (!isAlpacaConnected) return null;

  const isCurrentBotArmed = highlightBot === 'STOCK'
    ? Boolean(control?.stockBotEnabled)
    : Boolean(control?.optionBotEnabled);
  const killSwitchOn = Boolean(control?.killSwitchEnabled);

  return (
    <div
      data-testid={`trading-control-bar-${highlightBot.toLowerCase()}`}
      className={`rounded-xl border p-3.5 sm:p-4 transition-colors ${
        killSwitchOn
          ? 'bg-rose-950/35 border-rose-500/45'
          : isCurrentBotArmed
          ? 'bg-emerald-950/25 border-emerald-500/35'
          : 'bg-amber-950/25 border-amber-500/35'
      }`}
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-start sm:items-center gap-2.5">
          {killSwitchOn ? (
            <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5 sm:mt-0" />
          ) : isCurrentBotArmed ? (
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5 sm:mt-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
          )}
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-white">
              <span>Server Execution Gate</span>
              <span
                className={`px-2 py-0.5 rounded font-mono text-[10px] border ${
                  control?.stockBotEnabled
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-700'
                }`}
              >
                STOCK BOT: {control?.stockBotEnabled ? 'ARMED' : 'DISARMED'}
              </span>
              <span
                className={`px-2 py-0.5 rounded font-mono text-[10px] border ${
                  control?.optionBotEnabled
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-700'
                }`}
              >
                OPTION BOT: {control?.optionBotEnabled ? 'ARMED' : 'DISARMED'}
              </span>
              <span
                className={`px-2 py-0.5 rounded font-mono text-[10px] border ${
                  killSwitchOn
                    ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-700'
                }`}
              >
                KILL SWITCH: {killSwitchOn ? 'HALTED' : 'OFF'}
              </span>
            </div>
            <p className="text-[11px] text-zinc-400">
              {killSwitchOn
                ? 'Kill switch is active: new manual and bot entries are halted; closing/reducing exits remain permitted.'
                : isCurrentBotArmed
                ? `${highlightBot === 'STOCK' ? 'Stocks' : 'Options'} Auto-Bot orders are authorized on the server. Manual orders are also enabled.`
                : `${highlightBot === 'STOCK' ? 'Stocks' : 'Options'} Auto-Bot starts disarmed by default on the server. Click Arm ${highlightBot === 'STOCK' ? 'Stock' : 'Option'} Bot to allow autonomous cycle orders.`}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {highlightBot === 'STOCK' ? (
            <button
              type="button"
              data-testid="arm-stock-bot-btn"
              disabled={saving || loading || !control}
              onClick={() => updateControl({ stockBotEnabled: !control?.stockBotEnabled })}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 border ${
                control?.stockBotEnabled
                  ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-zinc-600'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-500 shadow-lg shadow-emerald-600/20'
              } disabled:opacity-50`}
            >
              <Zap className="w-3.5 h-3.5" />
              <span>{control?.stockBotEnabled ? 'Disarm Stock Bot' : 'Arm Stock Bot'}</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="arm-option-bot-btn"
              disabled={saving || loading || !control}
              onClick={() => updateControl({ optionBotEnabled: !control?.optionBotEnabled })}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 border ${
                control?.optionBotEnabled
                  ? 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-zinc-600'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-500 shadow-lg shadow-emerald-600/20'
              } disabled:opacity-50`}
            >
              <Zap className="w-3.5 h-3.5" />
              <span>{control?.optionBotEnabled ? 'Disarm Option Bot' : 'Arm Option Bot'}</span>
            </button>
          )}

          <button
            type="button"
            data-testid={`kill-switch-btn-${highlightBot.toLowerCase()}`}
            disabled={saving || loading || !control}
            onClick={() => updateControl({ killSwitchEnabled: !control?.killSwitchEnabled })}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition border ${
              killSwitchOn
                ? 'bg-emerald-700 hover:bg-emerald-600 text-white border-emerald-500/60'
                : 'bg-rose-950/70 hover:bg-rose-900/70 text-rose-200 border-rose-500/40'
            } disabled:opacity-50`}
          >
            {killSwitchOn ? 'Release Kill Switch' : 'Activate Kill Switch'}
          </button>

          <button
            type="button"
            onClick={fetchControl}
            disabled={loading || saving}
            className="p-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-white border border-zinc-700 transition"
            title="Refresh server trading-control status"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {feedback && (
        <div className="mt-2 text-[11px] text-emerald-300 font-medium">{feedback}</div>
      )}
      {errorMsg && (
        <div className="mt-2 text-[11px] text-rose-300 font-medium">{errorMsg}</div>
      )}
    </div>
  );
};
