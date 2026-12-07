import React, { useEffect, useMemo, useState } from 'react';
import {
  Send,
  X,
  TrendingUp,
  TrendingDown,
  AlertTriangle,
  CheckCircle2,
  AlertCircle,
  ShieldAlert,
} from 'lucide-react';
import type { AlpacaOrderInput } from '../hooks/useAlpacaPaper';
import type { Levels, canTrade } from '../utils/masterPlanCore';
import {
  generateOrderNonce,
  shouldRotateNonceAfterOrderAttempt,
  validateManualOrderTicket,
  type ManualOrderTimeInForce,
  type ManualOrderType,
} from '../utils/manualOrderTicket';

export interface DiagnosticsOrderModalProps {
  isOpen: boolean;
  onClose: () => void;
  symbol: string;
  sector: string;
  direction: 'long' | 'short';
  spotPrice: number;
  recommendedQty: number;
  levels: Levels;
  gate: ReturnType<typeof canTrade>;
  setupName: string;
  score: number;
  grade: string;
  isAlpacaConnected: boolean;
  buyingPower: number;
  accountEquity: number;
  alpacaStatusNote?: string | null;
  submitOrder: (
    payload: AlpacaOrderInput,
    executionPurpose?: 'MANUAL' | 'BOT',
  ) => Promise<{ ok: boolean; order?: any; error?: string; status?: number; code?: string }>;
}

export const DiagnosticsOrderModal: React.FC<DiagnosticsOrderModalProps> = ({
  isOpen,
  onClose,
  symbol,
  sector,
  direction,
  spotPrice,
  recommendedQty,
  levels,
  gate,
  setupName,
  score,
  grade,
  isAlpacaConnected,
  buyingPower,
  accountEquity,
  alpacaStatusNote,
  submitOrder,
}) => {
  const defaultSide: 'buy' | 'sell' = direction === 'short' ? 'sell' : 'buy';
  const initialQty = String(Math.max(1, Math.round(recommendedQty) || 1));

  const [side, setSide] = useState<'buy' | 'sell'>(defaultSide);
  const [qty, setQty] = useState<string>(initialQty);
  const [orderType, setOrderType] = useState<ManualOrderType>('market');
  const [timeInForce, setTimeInForce] = useState<ManualOrderTimeInForce>('day');
  const [limitPrice, setLimitPrice] = useState<string>(spotPrice > 0 ? spotPrice.toFixed(2) : '');
  const [stopPrice, setStopPrice] = useState<string>(spotPrice > 0 ? spotPrice.toFixed(2) : '');
  const [nonce, setNonce] = useState<string>(() => generateOrderNonce());
  const [submitting, setSubmitting] = useState(false);
  const [submitResult, setSubmitResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setSide(direction === 'short' ? 'sell' : 'buy');
    setQty(String(Math.max(1, Math.round(recommendedQty) || 1)));
    setOrderType('market');
    setTimeInForce('day');
    setLimitPrice(spotPrice > 0 ? spotPrice.toFixed(2) : '');
    setStopPrice(spotPrice > 0 ? spotPrice.toFixed(2) : '');
    setNonce(generateOrderNonce());
    setSubmitResult(null);
  }, [isOpen, symbol, direction, spotPrice, recommendedQty]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, submitting, onClose]);

  const rotateNonceOnEdit = () => {
    if (submitResult && !submitResult.ok) {
      setNonce(generateOrderNonce());
      setSubmitResult(null);
    }
  };

  const validation = useMemo(
    () =>
      validateManualOrderTicket({
        assetType: 'STOCK',
        symbol,
        side,
        qty,
        orderType,
        timeInForce,
        limitPrice: orderType === 'limit' || orderType === 'stop_limit' ? limitPrice : null,
        stopPrice: orderType === 'stop' || orderType === 'stop_limit' ? stopPrice : null,
        referencePrice: spotPrice > 0 ? spotPrice : null,
        accountEquity: accountEquity > 0 ? accountEquity : null,
        nonce,
      }),
    [symbol, side, qty, orderType, timeInForce, limitPrice, stopPrice, spotPrice, accountEquity, nonce],
  );

  if (!isOpen) return null;

  const numericQty = Number(qty);
  const validQty = Number.isFinite(numericQty) && numericQty > 0 ? numericQty : 0;
  const effectivePrice =
    orderType === 'limit' || orderType === 'stop_limit'
      ? Number(limitPrice) || spotPrice
      : orderType === 'stop'
      ? Number(stopPrice) || spotPrice
      : spotPrice;
  const estimatedTotalUsd =
    Number.isFinite(effectivePrice) && effectivePrice > 0 && validQty > 0
      ? Number((effectivePrice * validQty).toFixed(2))
      : 0;
  const estimatedRiskUsd =
    validQty > 0 && levels.riskPerUnit > 0
      ? Number((validQty * levels.riskPerUnit).toFixed(2))
      : 0;
  const stopRiskPctOfEquity =
    accountEquity > 0 && estimatedRiskUsd > 0
      ? Number(((estimatedRiskUsd / accountEquity) * 100).toFixed(1))
      : null;
  const exceedsBuyingPower =
    isAlpacaConnected && side === 'buy' && buyingPower > 0 && estimatedTotalUsd > buyingPower;
  const tp1Price = levels.targets[0]?.price ?? spotPrice;

  const handleConfirmSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAlpacaConnected || !validation.ok || !validation.payload || submitting) return;

    setSubmitting(true);
    setSubmitResult(null);
    try {
      const res = await submitOrder(validation.payload, 'MANUAL');
      if (res.ok) {
        setSubmitResult({
          ok: true,
          message: `Order sent to Alpaca Paper: ${validation.payload.side.toUpperCase()} ${validation.payload.qty} ${validation.payload.symbol} (${String(res.order?.status || 'accepted')}${res.order?.id ? `, ID ${String(res.order.id).slice(0, 8)}` : ''}).`,
        });
        setNonce(generateOrderNonce());
      } else {
        if (shouldRotateNonceAfterOrderAttempt(res)) {
          setNonce(generateOrderNonce());
        }
        setSubmitResult({
          ok: false,
          message: res.error || 'Alpaca Paper rejected the order.',
        });
      }
    } catch (err) {
      setSubmitResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Order submission failed.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="diagnostics-order-modal-title"
        data-testid="diagnostics-order-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg bg-zinc-900 border border-zinc-700 rounded-xl shadow-2xl overflow-hidden text-zinc-100"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800 bg-zinc-950/60">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3
                id="diagnostics-order-modal-title"
                className="text-sm font-bold text-white uppercase tracking-wide"
              >
                Alpaca Paper Order &middot; {symbol}
              </h3>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-mono font-bold">
                Grade {grade} ({score})
              </span>
            </div>
            <p className="text-[11px] text-zinc-400 truncate mt-0.5">
              {sector} &middot; {setupName}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close order confirmation dialog"
            onClick={onClose}
            disabled={submitting}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 transition disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleConfirmSubmit} className="p-4 space-y-3.5 text-xs">
          {/* Connection status notice when unauthenticated */}
          {!isAlpacaConnected && (
            <div className="rounded-lg bg-amber-950/40 border border-amber-500/35 px-3 py-2 text-[11px] text-amber-200 flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span>
                {alpacaStatusNote ||
                  'Alpaca Paper session is not active. Sign in with an authorized account to transmit orders.'}
              </span>
            </div>
          )}

          {/* Gate blocker warning when manual override */}
          {!gate.allow && (
            <div className="rounded-lg bg-amber-950/30 border border-amber-500/30 px-3 py-2 text-[11px] text-amber-200/90 flex items-start gap-2">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold">Bot Gate Warning: </span>
                <span>{gate.fails.map((f) => `${f.name}: ${f.detail}`).join(' · ')}</span>
              </div>
            </div>
          )}

          {/* Side + Order Type + TIF */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div>
              <span className="block text-[10px] font-semibold text-zinc-400 uppercase mb-1">
                Side
              </span>
              <div className="grid grid-cols-2 gap-1 p-1 bg-zinc-950 border border-zinc-800 rounded-lg">
                <button
                  type="button"
                  data-testid="diag-order-side-buy"
                  onClick={() => {
                    setSide('buy');
                    rotateNonceOnEdit();
                  }}
                  className={`py-1.5 rounded text-xs font-bold flex items-center justify-center gap-1 transition ${
                    side === 'buy' ? 'bg-emerald-600 text-white' : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  <TrendingUp className="w-3 h-3" />
                  <span>BUY</span>
                </button>
                <button
                  type="button"
                  data-testid="diag-order-side-sell"
                  onClick={() => {
                    setSide('sell');
                    rotateNonceOnEdit();
                  }}
                  className={`py-1.5 rounded text-xs font-bold flex items-center justify-center gap-1 transition ${
                    side === 'sell' ? 'bg-rose-600 text-white' : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  <TrendingDown className="w-3 h-3" />
                  <span>SELL</span>
                </button>
              </div>
            </div>

            <div>
              <label
                htmlFor="diag-order-type"
                className="block text-[10px] font-semibold text-zinc-400 uppercase mb-1"
              >
                Order Type
              </label>
              <select
                id="diag-order-type"
                data-testid="diag-order-type"
                value={orderType}
                onChange={(e) => {
                  const next = e.target.value as ManualOrderType;
                  setOrderType(next);
                  if ((next === 'limit' || next === 'stop_limit') && !limitPrice && spotPrice > 0) {
                    setLimitPrice(spotPrice.toFixed(2));
                  }
                  if ((next === 'stop' || next === 'stop_limit') && !stopPrice && spotPrice > 0) {
                    setStopPrice(spotPrice.toFixed(2));
                  }
                  rotateNonceOnEdit();
                }}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
              >
                <option value="market">MARKET</option>
                <option value="limit">LIMIT</option>
                <option value="stop">STOP</option>
                <option value="stop_limit">STOP LIMIT</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="diag-order-tif"
                className="block text-[10px] font-semibold text-zinc-400 uppercase mb-1"
              >
                Time in Force
              </label>
              <select
                id="diag-order-tif"
                data-testid="diag-order-tif"
                value={timeInForce}
                onChange={(e) => {
                  setTimeInForce(e.target.value as ManualOrderTimeInForce);
                  rotateNonceOnEdit();
                }}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
              >
                <option value="day">DAY</option>
                <option value="gtc">GTC</option>
              </select>
            </div>
          </div>

          {/* Qty & Editable Price */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label
                  htmlFor="diag-order-qty"
                  className="text-[10px] font-semibold text-zinc-400 uppercase"
                >
                  Shares Qty
                </label>
                <span className="text-[10px] text-zinc-400 font-mono">
                  Rec: {recommendedQty} sh
                </span>
              </div>
              <input
                id="diag-order-qty"
                data-testid="diag-order-qty"
                type="number"
                min="0.01"
                step="any"
                value={qty}
                onChange={(e) => {
                  setQty(e.target.value);
                  rotateNonceOnEdit();
                }}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
              />
            </div>

            {orderType === 'market' ? (
              <div>
                <span className="block text-[10px] font-semibold text-zinc-400 uppercase mb-1">
                  Execution Price
                </span>
                <div className="w-full bg-zinc-950/70 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-zinc-200 font-mono flex items-center justify-between">
                  <span>Market Spot</span>
                  <span className="font-bold text-white">${spotPrice.toFixed(2)}</span>
                </div>
              </div>
            ) : (
              <>
                {(orderType === 'limit' || orderType === 'stop_limit') && (
                  <div>
                    <label
                      htmlFor="diag-order-limit-price"
                      className="block text-[10px] font-semibold text-zinc-400 uppercase mb-1"
                    >
                      Limit Price ($)
                    </label>
                    <input
                      id="diag-order-limit-price"
                      data-testid="diag-order-limit-price"
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={limitPrice}
                      onChange={(e) => {
                        setLimitPrice(e.target.value);
                        rotateNonceOnEdit();
                      }}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
                    />
                  </div>
                )}
                {(orderType === 'stop' || orderType === 'stop_limit') && (
                  <div>
                    <label
                      htmlFor="diag-order-stop-price"
                      className="block text-[10px] font-semibold text-zinc-400 uppercase mb-1"
                    >
                      Stop Price ($)
                    </label>
                    <input
                      id="diag-order-stop-price"
                      data-testid="diag-order-stop-price"
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={stopPrice}
                      onChange={(e) => {
                        setStopPrice(e.target.value);
                        rotateNonceOnEdit();
                      }}
                      className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
                    />
                  </div>
                )}
              </>
            )}
          </div>

          {/* Live Order Summary Card */}
          <div className="bg-zinc-950 border border-zinc-800 rounded-lg p-3 space-y-1.5 font-mono text-[11px]">
            <div className="flex justify-between">
              <span className="text-zinc-400">Reference Price ({orderType.toUpperCase()}):</span>
              <span className="text-white font-semibold">
                ${Number.isFinite(effectivePrice) ? effectivePrice.toFixed(2) : spotPrice.toFixed(2)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">Estimated Total (Sum):</span>
              <span
                data-testid="diag-order-estimated-total"
                className="text-emerald-300 font-bold"
              >
                ${estimatedTotalUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                {validation.equityRiskPct !== null ? ` (${validation.equityRiskPct.toFixed(1)}% Eq)` : ''}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-400">Estimated Stop Risk ({validQty} sh):</span>
              <span className="text-amber-300">
                ${estimatedRiskUsd.toFixed(2)}
                {stopRiskPctOfEquity !== null ? ` (${stopRiskPctOfEquity.toFixed(1)}% Eq Risk)` : ''}
              </span>
            </div>
            <div className="flex justify-between border-t border-zinc-800/80 pt-1.5 text-[10px] text-zinc-400">
              <span>Levels Ref: SL ${levels.stop.price.toFixed(2)} &middot; TP1 ${tp1Price.toFixed(2)}</span>
              {isAlpacaConnected && (
                <span className={exceedsBuyingPower ? 'text-rose-400 font-bold' : 'text-zinc-300'}>
                  BP ${buyingPower.toLocaleString('en-US', { maximumFractionDigits: 0 })}
                </span>
              )}
            </div>
          </div>

          {!validation.ok && (
            <div className="text-[11px] text-amber-300 font-mono">{validation.error}</div>
          )}

          {exceedsBuyingPower && (
            <div className="text-[11px] text-rose-300 font-mono">
              Warning: Estimated total (${estimatedTotalUsd.toFixed(2)}) exceeds available Alpaca buying power (${buyingPower.toFixed(2)}).
            </div>
          )}

          {submitResult && (
            <div
              data-testid="diagnostics-order-result"
              className={`p-2.5 rounded-lg border text-xs flex items-start gap-2 ${
                submitResult.ok
                  ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-300'
                  : 'bg-rose-950/50 border-rose-500/40 text-rose-300'
              }`}
            >
              {submitResult.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span>{submitResult.message}</span>
            </div>
          )}

          {/* Footer Actions */}
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-800">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-3.5 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-semibold transition disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              data-testid="diagnostics-confirm-order-btn"
              disabled={!isAlpacaConnected || !validation.ok || submitting}
              className={`px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition shadow-lg disabled:opacity-45 ${
                side === 'buy'
                  ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/20'
                  : 'bg-rose-600 hover:bg-rose-500 text-white shadow-rose-600/20'
              }`}
            >
              <Send className="w-3.5 h-3.5" />
              <span>
                {submitting
                  ? 'Sending to Alpaca...'
                  : !isAlpacaConnected
                  ? 'Sign in for Alpaca'
                  : `Confirm ${side.toUpperCase()} ${validQty || 0} ${symbol}`}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
