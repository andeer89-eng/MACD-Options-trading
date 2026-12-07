import React, { useMemo, useState } from 'react';
import {
  Send,
  Layers,
  TrendingUp,
  TrendingDown,
  Search,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import {
  fetchAlpacaOptionContracts,
  fetchAlpacaOptionSnapshots,
  type AlpacaOptionContractDTO,
  type AlpacaOptionSnapshotDTO,
  type AlpacaOrderInput,
} from '../hooks/useAlpacaPaper';
import {
  generateOrderNonce,
  shouldRotateNonceAfterOrderAttempt,
  validateManualOrderTicket,
  type ManualOrderAssetType,
  type ManualOrderTimeInForce,
  type ManualOrderType,
} from '../utils/manualOrderTicket';

interface ManualOrderTicketProps {
  defaultAssetType: ManualOrderAssetType;
  isAlpacaConnected: boolean;
  accountEquity: number;
  buyingPower: number;
  optionsBuyingPower: number;
  optionsApprovedLevel: number;
  submitOrder: (
    payload: AlpacaOrderInput,
    executionPurpose?: 'MANUAL' | 'BOT',
  ) => Promise<{ ok: boolean; order?: any; error?: string; status?: number; code?: string }>;
  defaultSymbol?: string;
}

const QUICK_UNDERLYINGS = ['SPY', 'QQQ', 'IWM', 'AAPL', 'NVDA', 'MSFT'];

export const ManualOrderTicket: React.FC<ManualOrderTicketProps> = ({
  defaultAssetType,
  isAlpacaConnected,
  accountEquity,
  buyingPower,
  optionsBuyingPower,
  optionsApprovedLevel,
  submitOrder,
  defaultSymbol = 'SPY',
}) => {
  const [isExpanded, setIsExpanded] = useState(true);
  const [assetType, setAssetType] = useState<ManualOrderAssetType>(defaultAssetType);
  const [stockSymbol, setStockSymbol] = useState(defaultSymbol);
  const [optionUnderlying, setOptionUnderlying] = useState(defaultSymbol);
  const [optionTypeFilter, setOptionTypeFilter] = useState<'call' | 'put'>('call');
  const [optionSymbol, setOptionSymbol] = useState('');
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [qty, setQty] = useState<string>('1');
  const [orderType, setOrderType] = useState<ManualOrderType>('limit');
  const [timeInForce, setTimeInForce] = useState<ManualOrderTimeInForce>('day');
  const [limitPrice, setLimitPrice] = useState<string>('');
  const [stopPrice, setStopPrice] = useState<string>('');
  const [referencePrice, setReferencePrice] = useState<number | null>(null);

  const [chainLoading, setChainLoading] = useState(false);
  const [chainError, setChainError] = useState<string | null>(null);
  const [contracts, setContracts] = useState<AlpacaOptionContractDTO[]>([]);
  const [snapshotsBySymbol, setSnapshotsBySymbol] = useState<Record<string, AlpacaOptionSnapshotDTO>>({});
  const [nonce, setNonce] = useState<string>(() => generateOrderNonce());

  const [submitting, setSubmitting] = useState(false);
  const [submitResult, setSubmitResult] = useState<{ ok: boolean; message: string } | null>(null);

  const rotateNonceIfNeededForEdit = () => {
    if (submitResult && !submitResult.ok) {
      setNonce(generateOrderNonce());
      setSubmitResult(null);
    }
  };

  const activeSymbol = assetType === 'STOCK' ? stockSymbol : optionSymbol;

  const validation = useMemo(
    () =>
      validateManualOrderTicket({
        assetType,
        symbol: activeSymbol,
        side,
        qty,
        orderType,
        timeInForce: assetType === 'OPTION' ? 'day' : timeInForce,
        limitPrice,
        stopPrice,
        referencePrice,
        accountEquity,
        nonce,
      }),
    [assetType, activeSymbol, side, qty, orderType, timeInForce, limitPrice, stopPrice, referencePrice, accountEquity, nonce],
  );

  const handleLoadOptionChain = async () => {
    const underlying = optionUnderlying.trim().toUpperCase();
    if (!underlying) {
      setChainError('Enter an underlying ticker first (e.g. SPY).');
      return;
    }
    setChainLoading(true);
    setChainError(null);
    setContracts([]);
    setSnapshotsBySymbol({});
    try {
      const chainRes = await fetchAlpacaOptionContracts({
        underlying,
        type: optionTypeFilter,
        minDte: 3,
        maxDte: 45,
        limit: 20,
      });
      if (!chainRes.ok) {
        setChainError(chainRes.error || 'Failed to load Alpaca option chain.');
        return;
      }
      if (chainRes.contracts.length === 0) {
        setChainError(`No active ${optionTypeFilter.toUpperCase()} contracts found for ${underlying} (3–45 DTE).`);
        return;
      }
      setContracts(chainRes.contracts);

      const snapRes = await fetchAlpacaOptionSnapshots(
        chainRes.contracts.slice(0, 40).map((c) => c.symbol),
        'opra',
      );
      if (snapRes.ok) {
        const map: Record<string, AlpacaOptionSnapshotDTO> = {};
        for (const s of snapRes.snapshots) {
          map[s.symbol.toUpperCase()] = s;
        }
        setSnapshotsBySymbol(map);
      } else {
        setChainError(`Loaded contracts, but live quotes/Greeks unavailable: ${snapRes.error || 'snapshot error'}`);
      }
    } catch (err) {
      setChainError(err instanceof Error ? err.message : 'Unable to fetch option chain.');
    } finally {
      setChainLoading(false);
    }
  };

  const handleSelectContract = (contract: AlpacaOptionContractDTO) => {
    const snap = snapshotsBySymbol[contract.symbol.toUpperCase()];
    setAssetType('OPTION');
    setOptionSymbol(contract.symbol);
    setTimeInForce('day');
    setNonce(generateOrderNonce());
    setSubmitResult(null);

    const mid = snap?.bidPrice !== null && snap?.bidPrice !== undefined && snap?.askPrice !== null && snap?.askPrice !== undefined
      ? Number(((snap.bidPrice + snap.askPrice) / 2).toFixed(2))
      : snap?.askPrice ?? snap?.bidPrice ?? contract.close_price ?? null;

    if (mid !== null && mid > 0) {
      setReferencePrice(mid);
      if (orderType === 'limit' || orderType === 'stop_limit') {
        const suggested = side === 'buy'
          ? (snap?.askPrice && snap.askPrice > 0 ? snap.askPrice : mid)
          : (snap?.bidPrice && snap.bidPrice > 0 ? snap.bidPrice : mid);
        setLimitPrice(suggested.toFixed(2));
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAlpacaConnected || !validation.ok || !validation.payload || submitting) return;

    setSubmitting(true);
    setSubmitResult(null);
    try {
      const res = await submitOrder(validation.payload, 'MANUAL');
      if (res.ok) {
        setSubmitResult({
          ok: true,
          message: `Order submitted: ${validation.payload.side.toUpperCase()} ${validation.payload.qty} ${validation.payload.symbol} (${String(res.order?.status || 'accepted')}${res.order?.id ? `, ID ${String(res.order.id).slice(0, 8)}` : ''}).`,
        });
        setNonce(generateOrderNonce());
      } else {
        const shouldRotate = shouldRotateNonceAfterOrderAttempt(res);
        if (shouldRotate) {
          setNonce(generateOrderNonce());
        }
        const friendlyError =
          res.code === 'ORDER_INTENT_STATE_CONFLICT' ||
          /invalid order intent transition/i.test(res.error || '')
            ? 'Previous order attempt reached a terminal state; a fresh order ID has been generated—please submit again.'
            : res.error || 'Alpaca Paper rejected the order.';
        setSubmitResult({
          ok: false,
          message: friendlyError,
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
      data-testid={`manual-order-ticket-${defaultAssetType.toLowerCase()}`}
      className="bg-zinc-900 border border-zinc-800 rounded-xl shadow-lg overflow-hidden"
    >
      <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 border-b border-zinc-800/80">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-sky-500/15 border border-sky-500/30 text-sky-300 text-xs font-bold">
            <Layers className="w-3.5 h-3.5" />
            <span>Manual Paper Order Ticket</span>
          </span>
          <span className="text-[11px] text-zinc-400 font-mono">
            BP ${buyingPower.toLocaleString('en-US', { maximumFractionDigits: 0 })} · Opt BP ${optionsBuyingPower.toLocaleString('en-US', { maximumFractionDigits: 0 })} · Opt Lvl {optionsApprovedLevel}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setIsExpanded((v) => !v)}
          className="text-xs text-zinc-400 hover:text-white flex items-center gap-1 px-2 py-1 rounded bg-zinc-800/80 border border-zinc-700"
        >
          <span>{isExpanded ? 'Hide Ticket' : 'Open Ticket'}</span>
          {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>
      </div>

      {isExpanded && (
        <form onSubmit={handleSubmit} className="p-4 sm:p-5 space-y-4">
          {/* Asset Type + Side + Order Controls */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
            <div className="lg:col-span-3">
              <label className="block text-[11px] font-semibold text-zinc-400 uppercase mb-1">Asset Class</label>
              <div className="grid grid-cols-2 gap-1 p-1 bg-zinc-950 border border-zinc-800 rounded-lg">
                <button
                  type="button"
                  data-testid="ticket-mode-stock"
                  onClick={() => {
                    setAssetType('STOCK');
                    setSubmitResult(null);
                  }}
                  className={`py-1.5 rounded text-xs font-bold transition ${
                    assetType === 'STOCK'
                      ? 'bg-emerald-600 text-white shadow'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Stock / ETF
                </button>
                <button
                  type="button"
                  data-testid="ticket-mode-option"
                  onClick={() => {
                    setAssetType('OPTION');
                    setTimeInForce('day');
                    setSubmitResult(null);
                  }}
                  className={`py-1.5 rounded text-xs font-bold transition ${
                    assetType === 'OPTION'
                      ? 'bg-sky-600 text-white shadow'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  Option (OCC)
                </button>
              </div>
            </div>

            <div className="lg:col-span-2">
              <label className="block text-[11px] font-semibold text-zinc-400 uppercase mb-1">Side</label>
              <div className="grid grid-cols-2 gap-1 p-1 bg-zinc-950 border border-zinc-800 rounded-lg">
                <button
                  type="button"
                  data-testid="ticket-side-buy"
                  onClick={() => {
                    setSide('buy');
                    rotateNonceIfNeededForEdit();
                  }}
                  className={`py-1.5 rounded text-xs font-bold flex items-center justify-center gap-1 transition ${
                    side === 'buy'
                      ? 'bg-emerald-600 text-white'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  <TrendingUp className="w-3 h-3" />
                  <span>BUY</span>
                </button>
                <button
                  type="button"
                  data-testid="ticket-side-sell"
                  onClick={() => {
                    setSide('sell');
                    rotateNonceIfNeededForEdit();
                  }}
                  className={`py-1.5 rounded text-xs font-bold flex items-center justify-center gap-1 transition ${
                    side === 'sell'
                      ? 'bg-rose-600 text-white'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                >
                  <TrendingDown className="w-3 h-3" />
                  <span>SELL</span>
                </button>
              </div>
            </div>

            <div className="lg:col-span-3">
              <label className="block text-[11px] font-semibold text-zinc-400 uppercase mb-1">
                {assetType === 'STOCK' ? 'Stock Symbol' : 'OCC Option Contract'}
              </label>
              <input
                type="text"
                data-testid="ticket-symbol-input"
                value={activeSymbol}
                onChange={(e) => {
                  const val = e.target.value.toUpperCase();
                  if (assetType === 'STOCK') setStockSymbol(val);
                  else setOptionSymbol(val);
                  rotateNonceIfNeededForEdit();
                  setSubmitResult(null);
                }}
                placeholder={assetType === 'STOCK' ? 'SPY, AAPL, NVDA...' : 'SPY261218C00600000'}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
              />
            </div>

            <div className="lg:col-span-2">
              <label className="block text-[11px] font-semibold text-zinc-400 uppercase mb-1">
                {assetType === 'STOCK' ? 'Shares Qty' : 'Contracts'}
              </label>
              <input
                type="number"
                data-testid="ticket-qty-input"
                min={assetType === 'OPTION' ? 1 : 0.01}
                step={assetType === 'OPTION' ? 1 : 'any'}
                value={qty}
                onChange={(e) => {
                  setQty(e.target.value);
                  rotateNonceIfNeededForEdit();
                }}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
              />
            </div>

            <div className="lg:col-span-2">
              <label className="block text-[11px] font-semibold text-zinc-400 uppercase mb-1">Order Type</label>
              <select
                data-testid="ticket-order-type"
                value={orderType}
                onChange={(e) => {
                  setOrderType(e.target.value as ManualOrderType);
                  rotateNonceIfNeededForEdit();
                }}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
              >
                <option value="limit">LIMIT</option>
                <option value="market">MARKET</option>
                <option value="stop">STOP</option>
                <option value="stop_limit">STOP LIMIT</option>
              </select>
            </div>
          </div>

          {/* Price / TIF + Quick Symbols */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
            {(orderType === 'limit' || orderType === 'stop_limit') && (
              <div className="lg:col-span-3">
                <label className="block text-[11px] font-semibold text-zinc-400 uppercase mb-1">
                  Limit Price ($)
                </label>
                <input
                  type="number"
                  data-testid="ticket-limit-price"
                  min="0.01"
                  step="0.01"
                  value={limitPrice}
                  onChange={(e) => {
                    setLimitPrice(e.target.value);
                    rotateNonceIfNeededForEdit();
                  }}
                  placeholder="0.00"
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
                />
              </div>
            )}

            {(orderType === 'stop' || orderType === 'stop_limit') && (
              <div className="lg:col-span-3">
                <label className="block text-[11px] font-semibold text-zinc-400 uppercase mb-1">
                  Stop Price ($)
                </label>
                <input
                  type="number"
                  data-testid="ticket-stop-price"
                  min="0.01"
                  step="0.01"
                  value={stopPrice}
                  onChange={(e) => {
                    setStopPrice(e.target.value);
                    rotateNonceIfNeededForEdit();
                  }}
                  placeholder="0.00"
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
                />
              </div>
            )}

            <div className="lg:col-span-2">
              <label className="block text-[11px] font-semibold text-zinc-400 uppercase mb-1">Time in Force</label>
              <select
                value={assetType === 'OPTION' ? 'day' : timeInForce}
                disabled={assetType === 'OPTION'}
                onChange={(e) => {
                  setTimeInForce(e.target.value as ManualOrderTimeInForce);
                  rotateNonceIfNeededForEdit();
                }}
                className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-2.5 py-2 text-xs text-white font-mono disabled:opacity-60"
              >
                <option value="day">DAY</option>
                {assetType === 'STOCK' && <option value="gtc">GTC</option>}
              </select>
            </div>

            {assetType === 'STOCK' && (
              <div className="lg:col-span-7 flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-zinc-500 mr-1">Quick Ticker:</span>
                {QUICK_UNDERLYINGS.map((sym) => (
                  <button
                    key={sym}
                    type="button"
                    onClick={() => {
                      setStockSymbol(sym);
                      rotateNonceIfNeededForEdit();
                    }}
                    className={`px-2 py-1 rounded text-[11px] font-mono border transition ${
                      stockSymbol === sym
                        ? 'bg-emerald-600/20 text-emerald-300 border-emerald-500/40'
                        : 'bg-zinc-950 text-zinc-400 border-zinc-800 hover:text-white'
                    }`}
                  >
                    {sym}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Option Chain Loader (Option mode only) */}
          {assetType === 'OPTION' && (
            <div className="rounded-xl bg-zinc-950/70 border border-zinc-800 p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold text-sky-300">Alpaca Option Chain Lookup</span>
                  <input
                    type="text"
                    value={optionUnderlying}
                    onChange={(e) => setOptionUnderlying(e.target.value.toUpperCase())}
                    placeholder="SPY"
                    className="w-24 bg-zinc-900 border border-zinc-700 rounded px-2.5 py-1 text-xs text-white font-mono"
                  />
                  <div className="flex rounded overflow-hidden border border-zinc-700 text-xs font-bold">
                    <button
                      type="button"
                      onClick={() => setOptionTypeFilter('call')}
                      className={`px-2.5 py-1 ${
                        optionTypeFilter === 'call' ? 'bg-emerald-600 text-white' : 'bg-zinc-900 text-zinc-400'
                      }`}
                    >
                      CALLS
                    </button>
                    <button
                      type="button"
                      onClick={() => setOptionTypeFilter('put')}
                      className={`px-2.5 py-1 ${
                        optionTypeFilter === 'put' ? 'bg-rose-600 text-white' : 'bg-zinc-900 text-zinc-400'
                      }`}
                    >
                      PUTS
                    </button>
                  </div>
                  <button
                    type="button"
                    data-testid="load-option-chain-btn"
                    disabled={chainLoading || !isAlpacaConnected}
                    onClick={handleLoadOptionChain}
                    className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5 transition"
                  >
                    {chainLoading ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                    <span>{chainLoading ? 'Loading Chain...' : 'Load Chain & Quotes'}</span>
                  </button>
                </div>
                <span className="text-[11px] text-zinc-500 font-mono">
                  OPRA → indicative auto-fallback + BS Greeks
                </span>
              </div>

              {chainError && (
                <div className="text-[11px] text-amber-300 bg-amber-950/40 border border-amber-500/30 rounded-lg px-3 py-2">
                  {chainError}
                </div>
              )}

              {contracts.length > 0 && (
                <div className="max-h-56 overflow-y-auto border border-zinc-800 rounded-lg">
                  <table className="w-full text-left text-[11px]">
                    <thead className="bg-zinc-900 text-zinc-400 sticky top-0">
                      <tr>
                        <th className="px-2.5 py-1.5">Contract (OCC)</th>
                        <th className="px-2.5 py-1.5">Exp</th>
                        <th className="px-2.5 py-1.5 text-right">Strike</th>
                        <th className="px-2.5 py-1.5 text-right">Bid / Ask</th>
                        <th className="px-2.5 py-1.5 text-right">Spread</th>
                        <th className="px-2.5 py-1.5 text-right">IV</th>
                        <th className="px-2.5 py-1.5 text-right">Delta Δ</th>
                        <th className="px-2.5 py-1.5 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/80">
                      {contracts.map((c) => {
                        const snap = snapshotsBySymbol[c.symbol.toUpperCase()];
                        const isSelected = optionSymbol === c.symbol;
                        return (
                          <tr
                            key={c.symbol}
                            className={`hover:bg-zinc-900/80 ${isSelected ? 'bg-sky-950/35' : ''}`}
                          >
                            <td className="px-2.5 py-1.5 font-mono text-white">{c.symbol}</td>
                            <td className="px-2.5 py-1.5 font-mono text-zinc-400">{c.expiration_date}</td>
                            <td className="px-2.5 py-1.5 font-mono text-right text-white">
                              ${c.strike_price.toFixed(2)}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono text-right text-emerald-300">
                              {snap?.bidPrice !== null && snap?.bidPrice !== undefined && snap?.askPrice !== null && snap?.askPrice !== undefined
                                ? `$${snap.bidPrice.toFixed(2)} / $${snap.askPrice.toFixed(2)}`
                                : c.close_price !== null
                                ? `Close $${c.close_price.toFixed(2)}`
                                : '—'}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono text-right text-zinc-300">
                              {snap?.spreadPercent !== null && snap?.spreadPercent !== undefined
                                ? `${snap.spreadPercent.toFixed(1)}%`
                                : '—'}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono text-right text-zinc-300">
                              {snap?.impliedVolatility !== null && snap?.impliedVolatility !== undefined
                                ? `${(snap.impliedVolatility * 100).toFixed(0)}%`
                                : '—'}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono text-right text-sky-300">
                              {snap?.delta !== null && snap?.delta !== undefined
                                ? snap.delta.toFixed(2)
                                : '—'}
                            </td>
                            <td className="px-2.5 py-1.5 text-right">
                              <button
                                type="button"
                                onClick={() => handleSelectContract(c)}
                                className={`px-2 py-0.5 rounded font-semibold ${
                                  isSelected
                                    ? 'bg-sky-600 text-white'
                                    : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200'
                                }`}
                              >
                                {isSelected ? 'Selected' : 'Select'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Validation / Risk Preview + Submit */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-zinc-800/80">
            <div className="text-xs space-y-0.5">
              {validation.ok ? (
                <div className="text-zinc-300 font-mono">
                  {validation.estimatedNotionalUsd !== null
                    ? `Est. Notional: $${validation.estimatedNotionalUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
                    : 'Market order notional determined at fill'}
                  {validation.isOption && validation.optionType === 'PUT' && side === 'sell' && validation.estimatedCollateralUsd !== null && (
                    <span> · CSP Collateral: ${validation.estimatedCollateralUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })}</span>
                  )}
                  {validation.equityRiskPct !== null && (
                    <span className={validation.equityRiskPct > 10 ? ' text-amber-300' : ' text-emerald-300'}>
                      {' '}({validation.equityRiskPct.toFixed(2)}% of Equity)
                    </span>
                  )}
                </div>
              ) : (
                <div className="text-amber-300 text-xs">{validation.error}</div>
              )}
            </div>

            <button
              type="submit"
              data-testid="submit-manual-order-btn"
              disabled={!isAlpacaConnected || !validation.ok || submitting}
              className={`px-4 py-2 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition shadow-lg ${
                side === 'buy'
                  ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/20'
                  : 'bg-rose-600 hover:bg-rose-500 text-white shadow-rose-600/20'
              } disabled:opacity-45`}
            >
              <Send className="w-3.5 h-3.5" />
              <span>
                {submitting
                  ? 'Submitting to Alpaca...'
                  : `${side.toUpperCase()} ${validation.normalizedSymbol || assetType}`}
              </span>
            </button>
          </div>

          {submitResult && (
            <div
              data-testid="manual-order-submit-result"
              className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
                submitResult.ok
                  ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-300'
                  : 'bg-rose-950/50 border-rose-500/40 text-rose-300'
              }`}
            >
              {submitResult.ok ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{submitResult.message}</span>
            </div>
          )}
        </form>
      )}
    </div>
  );
};
