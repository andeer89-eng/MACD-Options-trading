import { evaluatePortfolioRisk, evaluateLongOptionOrderRisk, evaluateShortPutOrderRisk, type PortfolioRiskOrder, type PortfolioRiskPosition } from '../../src/utils/portfolioRiskEngine.ts';
import { applyOpraGreeksToRiskPositions } from '../../src/utils/portfolioRiskGreeks.ts';
import { estimateBlackScholesOptionGreeks, parseOccOptionFull } from '../../src/utils/optionBlackScholesFallback.ts';
import { validateShortPutEntryQuote } from './optionQuotePolicy.ts';
import { evaluateOrderSubmissionGate } from './orderGate.ts';
import type { OrderIntentSource } from './orderIntent.ts';

export const ALPACA_PAPER_ENDPOINT = 'https://paper-api.alpaca.markets';
export const ALPACA_DATA_ENDPOINT = 'https://data.alpaca.markets';

const OCC_OPTION_REGEX = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const EQUITY_SYMBOL_REGEX = /^[A-Z][A-Z0-9.\-]{0,9}$/;
const FUTURES_OR_UNSUPPORTED_REGEX = /(=F$|=X$|^\/)/i;

export interface AlpacaResolvedConfig {
  configured: boolean;
  mode: 'PAPER';
  paperEndpoint: string;
  dataEndpoint: string;
  keyId?: string;
  secretKey?: string;
  paperViolation?: boolean;
  message: string;
}

export interface AlpacaAccountSummary {
  id: string;
  account_number: string;
  status: string;
  currency: string;
  cash: number;
  buying_power: number;
  options_buying_power: number;
  options_approved_level: number;
  equity: number;
  last_equity: number;
  day_pnl: number;
  day_pnl_pct: number;
  pattern_day_trader: boolean;
  trading_blocked: boolean;
  account_blocked: boolean;
  trade_suspended_by_user: boolean;
}

export interface AlpacaPositionItem {
  asset_id: string;
  symbol: string;
  asset_class: 'us_equity' | 'us_option' | string;
  qty: number;
  side: 'long' | 'short';
  avg_entry_price: number;
  current_price: number;
  market_value: number;
  cost_basis: number;
  unrealized_pl: number;
  unrealized_plpc: number;
  change_today: number;
}

export interface AlpacaOrderItem {
  id: string;
  client_order_id?: string;
  symbol: string;
  asset_class: 'us_equity' | 'us_option' | string;
  side: 'buy' | 'sell';
  qty: number;
  filled_qty: number;
  filled_avg_price: number | null;
  type: string;
  time_in_force: string;
  limit_price: number | null;
  stop_price: number | null;
  status: string;
  submitted_at: string;
  filled_at: string | null;
}

export interface AlpacaFillActivity {
  id: string;
  order_id: string;
  symbol: string;
  side: 'buy' | 'sell' | 'sell_short' | string;
  qty: number;
  price: number;
  transaction_time: string;
}

export interface AlpacaOptionLifecycleActivity {
  id: string;
  activity_type: 'OPASN' | 'OPEXC' | 'OPEXP' | 'OPTRD' | 'OPCA' | 'OPCSH' | string;
  activity_sub_type?: string;
  date: string;
  symbol: string;
  qty: number;
  net_amount: number;
  price: number | null;
  status: string;
  description: string;
}

export interface AlpacaOptionContractItem {
  id: string;
  symbol: string;
  name: string;
  underlying_symbol: string;
  expiration_date: string;
  type: 'put' | 'call';
  strike_price: number;
  close_price: number | null;
  open_interest: number | null;
  tradable: boolean;
}

export interface AlpacaHistoricalEquityBar {
  timestampMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface AlpacaHistoricalEquityBarsResult {
  symbol: string;
  timeframe: '1Day';
  feed: 'iex';
  adjustment: 'all';
  timezone: 'UTC';
  fetchedAt: string;
  start: string;
  end: string;
  bars: AlpacaHistoricalEquityBar[];
  complete: boolean;
}

export interface AlpacaHistoricalOptionBar {
  symbol: string;
  timestampMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  tradeCount: number | null;
  vwap: number | null;
}

export interface AlpacaHistoricalOptionBarsResult {
  symbols: string[];
  timeframe: '1Min' | '5Min' | '15Min' | '30Min' | '1Hour' | '4Hour' | '1Day' | '1Week';
  feed: 'opra' | 'indicative';
  fetchedAt: string;
  start: string;
  end: string;
  barsBySymbol: Record<string, AlpacaHistoricalOptionBar[]>;
  complete: boolean;
}

export interface AlpacaOptionSnapshotItem {
  symbol: string;
  feed: 'opra' | 'indicative';
  bidPrice: number | null;
  askPrice: number | null;
  bidSize: number;
  askSize: number;
  quoteTimestamp: string | null;
  quoteAgeMs: number | null;
  spreadPercent: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  impliedVolatility: number | null;
  tradePrice: number | null;
  tradeSize: number;
  tradeTimestamp: string | null;
  quoteStatus: 'FRESH' | 'STALE' | 'INVALID' | 'MISSING';
  isUsable: boolean;
}

export interface AlpacaPortfolioEquityPoint { timestamp: number; equity: number; }

export interface AlpacaOverviewResponse {
  configured: boolean;
  mode: 'PAPER';
  paperEndpoint: string;
  paperViolation?: boolean;
  message: string;
  fetchedAt: string;
  account: AlpacaAccountSummary | null;
  positions: AlpacaPositionItem[];
  equityPositions: AlpacaPositionItem[];
  optionPositions: AlpacaPositionItem[];
  orders: AlpacaOrderItem[];
  fills: AlpacaFillActivity[];
  portfolioHistory: AlpacaPortfolioEquityPoint[];
  portfolioHistoryComplete: boolean;
  portfolioHistoryError?: string;
  fillHistoryComplete: boolean;
  fillHistoryError?: string;
  orderHistoryComplete: boolean;
  optionLifecycleActivities: AlpacaOptionLifecycleActivity[];
  optionLifecycleHistoryComplete: boolean;
  optionLifecycleHistoryError?: string;
  error?: string;
}

export interface AlpacaOrderRequestInput {
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  type: 'market' | 'limit' | 'stop' | 'stop_limit';
  time_in_force?: 'day' | 'gtc';
  limit_price?: number;
  stop_price?: number;
  client_order_id?: string;
  order_class?: 'simple' | 'bracket';
  take_profit?: { limit_price: number };
  stop_loss?: { stop_price: number; limit_price?: number };
}

export interface AccountRiskReservationInput {
  accountId: string;
  fencingToken: number;
  clientOrderId: string;
  symbol: string;
  assetClass: 'us_equity' | 'us_option';
  side: 'buy' | 'sell';
  qty: number;
  exposureUsd: number;
  baselinePositionQty: number;
}

export interface AccountRiskReservationView {
  clientOrderId: string;
  symbol: string;
  assetClass: 'us_equity' | 'us_option';
  side: 'buy' | 'sell';
  qty: number;
  exposureUsd: number;
  baselinePositionQty: number;
  status: 'RESERVED' | 'SUBMITTED' | 'UNKNOWN';
  brokerOrderId?: string;
}

export interface OrderSubmissionLifecycleHooks {
  /**
   * Server trading halt state. Required at runtime: a submission without it is
   * refused with 503, so no direct caller can bypass the kill switch. The gate
   * runs after resolving whether the order adds or reduces exposure, so a halt
   * can never trap a position.
   */
  tradingHalt?: {
    source: OrderIntentSource;
    globalKillSwitch: boolean;
    ownerKillSwitch: boolean;
  };
  onAcquireAccountRiskLease?: (accountId: string) => Promise<{ fencingToken: number } | null>;
  onVerifyAccountRiskLease?: (accountId: string, fencingToken: number) => Promise<boolean>;
  onReleaseAccountRiskLease?: (accountId: string, fencingToken: number) => Promise<boolean>;
  onListAccountRiskReservations?: (accountId: string) => Promise<AccountRiskReservationView[]>;
  onReserveAccountRiskReservation?: (input: AccountRiskReservationInput) => Promise<boolean>;
  onSetAccountRiskReservationStatus?: (input: {
    accountId: string; clientOrderId: string; fencingToken: number;
    status: 'SUBMITTED' | 'UNKNOWN'; brokerOrderId?: string;
  }) => Promise<boolean>;
  onRemoveAccountRiskReservation?: (input: {
    accountId: string; clientOrderId: string; fencingToken: number;
  }) => Promise<boolean>;
  /**
   * Optional audit seam: receives the exact enriched inputs handed to the
   * pre-order portfolio risk gate. Callers must treat them as read-only.
   */
  onRiskGateInput?: (input: {
    positions: PortfolioRiskPosition[];
    openOrders: PortfolioRiskOrder[];
  }) => void;
  onRiskApproved?: () => Promise<unknown> | unknown;
  onSubmissionPending?: () => Promise<unknown> | unknown;
}

export type FetchLike = typeof fetch;

export interface AlpacaServiceOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  now?: () => number;
}

function isPlaceholderCredential(val: string | undefined): boolean {
  if (!val) return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  return /^MY_ALPACA_/i.test(trimmed) || trimmed === 'YOUR_API_KEY' || trimmed === 'YOUR_SECRET_KEY';
}

export function isValidAlpacaPaperUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'paper-api.alpaca.markets';
  } catch {
    return false;
  }
}

export function resolveAlpacaConfig(
  env: Record<string, string | undefined> = process.env
): AlpacaResolvedConfig {
  const rawBaseUrl = (env.APCA_API_BASE_URL || env.ALPACA_API_BASE_URL || ALPACA_PAPER_ENDPOINT).trim();
  const normalizedBaseUrl = rawBaseUrl.replace(/\/+$/, '');
  const dataEndpoint = (env.APCA_DATA_BASE_URL || ALPACA_DATA_ENDPOINT).trim().replace(/\/+$/, '');

  if (!isValidAlpacaPaperUrl(normalizedBaseUrl)) {
    return {
      configured: false,
      mode: 'PAPER',
      paperEndpoint: normalizedBaseUrl,
      dataEndpoint,
      paperViolation: true,
      message:
        'Live Alpaca trading endpoints are blocked. Set APCA_API_BASE_URL=https://paper-api.alpaca.markets for Paper Trading only.',
    };
  }

  const keyId = (env.APCA_API_KEY_ID || env.ALPACA_API_KEY || '').trim();
  const secretKey = (env.APCA_API_SECRET_KEY || env.ALPACA_SECRET_KEY || '').trim();

  if (isPlaceholderCredential(keyId) || isPlaceholderCredential(secretKey)) {
    return {
      configured: false,
      mode: 'PAPER',
      paperEndpoint: ALPACA_PAPER_ENDPOINT,
      dataEndpoint,
      message:
        'Alpaca Paper credentials are not configured. Set APCA_API_KEY_ID and APCA_API_SECRET_KEY in your server environment (.env).',
    };
  }

  return {
    configured: true,
    mode: 'PAPER',
    paperEndpoint: ALPACA_PAPER_ENDPOINT,
    dataEndpoint,
    keyId,
    secretKey,
    message: 'Connected to Alpaca Paper Trading (paper-api.alpaca.markets).',
  };
}

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function isOccOptionSymbol(symbol: string): boolean {
  return OCC_OPTION_REGEX.test(symbol.trim().toUpperCase());
}

export function validateOrderRequest(
  raw: Partial<AlpacaOrderRequestInput>
): { ok: true; payload: AlpacaOrderRequestInput; isOption: boolean } | { ok: false; error: string } {
  const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim().toUpperCase() : '';
  if (!symbol || FUTURES_OR_UNSUPPORTED_REGEX.test(symbol)) {
    return {
      ok: false,
      error: `Invalid or unsupported Alpaca Paper symbol "${symbol || ''}". Only US equities/ETFs and OCC option contracts are tradable on Alpaca Paper.`,
    };
  }

  const isOption = isOccOptionSymbol(symbol);
  if (!isOption && !EQUITY_SYMBOL_REGEX.test(symbol)) {
    return {
      ok: false,
      error: `Symbol "${symbol}" is not a valid US equity ticker or OCC option symbol.`,
    };
  }

  const side = raw.side;
  if (side !== 'buy' && side !== 'sell') {
    return { ok: false, error: 'Order side must be "buy" or "sell".' };
  }

  const qty = Number(raw.qty);
  if (!Number.isFinite(qty) || qty <= 0) {
    return { ok: false, error: 'Order quantity must be a positive finite number.' };
  }
  if (isOption && !Number.isInteger(qty)) {
    return { ok: false, error: 'Option order contracts qty must be a whole integer.' };
  }

  const type = raw.type || 'market';
  if (!['market', 'limit', 'stop', 'stop_limit'].includes(type)) {
    return { ok: false, error: `Unsupported order type "${type}".` };
  }

  const tif = raw.time_in_force || 'day';
  if (isOption && tif !== 'day') {
    return { ok: false, error: 'Alpaca Paper option orders require time_in_force="day".' };
  }
  if (tif !== 'day' && tif !== 'gtc') {
    return { ok: false, error: `Unsupported time_in_force "${tif}".` };
  }

  if ((type === 'limit' || type === 'stop_limit') && (!Number.isFinite(Number(raw.limit_price)) || Number(raw.limit_price) <= 0)) {
    return { ok: false, error: 'Limit orders require a positive limit_price.' };
  }
  if ((type === 'stop' || type === 'stop_limit') && (!Number.isFinite(Number(raw.stop_price)) || Number(raw.stop_price) <= 0)) {
    return { ok: false, error: 'Stop orders require a positive stop_price.' };
  }

  const payload: AlpacaOrderRequestInput = {
    symbol,
    side,
    qty,
    type,
    time_in_force: tif,
  };
  if (raw.limit_price !== undefined && Number.isFinite(Number(raw.limit_price))) {
    payload.limit_price = Number(Number(raw.limit_price).toFixed(2));
  }
  if (raw.stop_price !== undefined && Number.isFinite(Number(raw.stop_price))) {
    payload.stop_price = Number(Number(raw.stop_price).toFixed(2));
  }
  if (raw.client_order_id !== undefined) {
    const clientOrderId = typeof raw.client_order_id === 'string' ? raw.client_order_id.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(clientOrderId)) {
      return { ok: false, error: 'client_order_id must contain 1-48 alphanumeric, dash, or underscore characters.' };
    }
    // Preserve the exact validated identifier. Never truncate an ID after it
    // has been bound to an immutable order intent in the execution ledger.
    payload.client_order_id = clientOrderId;
  }
  if (!isOption && raw.order_class === 'bracket') {
    payload.order_class = 'bracket';
    if (raw.take_profit && Number.isFinite(Number(raw.take_profit.limit_price))) {
      payload.take_profit = { limit_price: Number(Number(raw.take_profit.limit_price).toFixed(2)) };
    }
    if (raw.stop_loss && Number.isFinite(Number(raw.stop_loss.stop_price))) {
      payload.stop_loss = {
        stop_price: Number(Number(raw.stop_loss.stop_price).toFixed(2)),
        ...(raw.stop_loss.limit_price !== undefined && Number.isFinite(Number(raw.stop_loss.limit_price))
          ? { limit_price: Number(Number(raw.stop_loss.limit_price).toFixed(2)) }
          : {}),
      };
    }
  }

  return { ok: true, payload, isOption };
}

export class AlpacaApiError extends Error {
  status: number;
  /** Optional machine-readable refusal code returned to API callers. */
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createAlpacaService(options: AlpacaServiceOptions = {}) {
  const fetchFn: FetchLike = options.fetchImpl || fetch;
  const now = options.now ?? Date.now;
  const getConfig = () => resolveAlpacaConfig(options.env ?? process.env);

  async function getLatestEquityTrade(symbol: string): Promise<{
    symbol: string;
    price: number;
    timestamp: string;
    feed: 'iex';
  }> {
    const cleanSymbol = String(symbol || '').trim().toUpperCase();
    if (!EQUITY_SYMBOL_REGEX.test(cleanSymbol) || FUTURES_OR_UNSUPPORTED_REGEX.test(cleanSymbol) ||
        isOccOptionSymbol(cleanSymbol)) {
      throw new AlpacaApiError(400, 'Latest IEX trades support US equity/ETF symbols only.');
    }
    const cfg = getConfig();
    if (!cfg.configured || !cfg.keyId || !cfg.secretKey) {
      throw new AlpacaApiError(503, 'Alpaca Paper credentials are unavailable for an underlying market-data check.');
    }
    const url = `${cfg.dataEndpoint}/v2/stocks/${encodeURIComponent(cleanSymbol)}/trades/latest?feed=iex`;
    const response = await fetchFn(url, {
      headers: {
        'APCA-API-KEY-ID': cfg.keyId,
        'APCA-API-SECRET-KEY': cfg.secretKey,
        'Content-Type': 'application/json',
      },
    });
    const body = await response.json().catch(() => null) as any;
    const price = toNum(body?.trade?.p, 0);
    const timestamp = String(body?.trade?.t || '');
    const tradeTimestamp = Date.parse(timestamp);
    const ageMs = now() - tradeTimestamp;
    if (!response.ok || price <= 0 || !Number.isFinite(tradeTimestamp) ||
        ageMs < -5_000 || ageMs > 90_000) {
      throw new AlpacaApiError(503, `Unable to obtain a fresh Alpaca IEX underlying trade for ${cleanSymbol}.`);
    }
    return { symbol: cleanSymbol, price, timestamp: new Date(tradeTimestamp).toISOString(), feed: 'iex' };
  }

  async function fetchLatestEquityPrice(symbol: string): Promise<number> {
    const cfg = getConfig();
    if (!cfg.configured || !cfg.keyId || !cfg.secretKey) {
      throw new AlpacaApiError(503, 'Alpaca Paper credentials are unavailable for a market-price risk check.');
    }
    const url = `${cfg.dataEndpoint}/v2/stocks/${encodeURIComponent(symbol)}/trades/latest?feed=iex`;
    const response = await fetchFn(url, {
      headers: {
        'APCA-API-KEY-ID': cfg.keyId,
        'APCA-API-SECRET-KEY': cfg.secretKey,
        'Content-Type': 'application/json',
      },
    });
    const body = await response.json().catch(() => null) as any;
    const price = toNum(body?.trade?.p, 0);
    const tradeTimestamp = Date.parse(String(body?.trade?.t || ''));
    const quoteAgeMs = Date.now() - tradeTimestamp;
    if (!response.ok || price <= 0 || !Number.isFinite(tradeTimestamp) ||
        quoteAgeMs < -5_000 || quoteAgeMs > 90_000) {
      throw new AlpacaApiError(503, `Unable to obtain a fresh market price for ${symbol}; new equity entries are disabled.`);
    }
    return price;
  }

  async function fetchSpotPriceForOptionGreeks(symbol: string): Promise<number | null> {
    const cfg = getConfig();
    if (!cfg.configured || !cfg.keyId || !cfg.secretKey) return null;
    try {
      const url = `${cfg.dataEndpoint}/v2/stocks/${encodeURIComponent(symbol)}/trades/latest?feed=iex`;
      const response = await fetchFn(url, {
        headers: {
          'APCA-API-KEY-ID': cfg.keyId,
          'APCA-API-SECRET-KEY': cfg.secretKey,
          'Content-Type': 'application/json',
        },
      });
      if (response.ok) {
        const body = await response.json().catch(() => null) as any;
        const price = toNum(body?.trade?.p, 0);
        if (price > 0) return price;
      }
      const barUrl = `${cfg.dataEndpoint}/v2/stocks/${encodeURIComponent(symbol)}/bars?timeframe=1Day&limit=1&feed=iex`;
      const barRes = await fetchFn(barUrl, {
        headers: {
          'APCA-API-KEY-ID': cfg.keyId,
          'APCA-API-SECRET-KEY': cfg.secretKey,
          'Content-Type': 'application/json',
        },
      });
      if (barRes.ok) {
        const barBody = await barRes.json().catch(() => null) as any;
        const close = toNum(barBody?.bars?.[0]?.c, 0);
        if (close > 0) return close;
      }
    } catch {
      return null;
    }
    return null;
  }

  async function alpacaRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
    const cfg = getConfig();
    if (!cfg.configured || !cfg.keyId || !cfg.secretKey) {
      throw new AlpacaApiError(503, cfg.message);
    }
    const targetUrl = `${cfg.paperEndpoint}${path}`;
    if (!isValidAlpacaPaperUrl(cfg.paperEndpoint)) {
      throw new AlpacaApiError(403, 'Blocked non-Paper Alpaca endpoint.');
    }

    const res = await fetchFn(targetUrl, {
      ...init,
      headers: {
        'APCA-API-KEY-ID': cfg.keyId,
        'APCA-API-SECRET-KEY': cfg.secretKey,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });

    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { message: text };
    }

    if (!res.ok) {
      const msg = parsed?.message || parsed?.error || `Alpaca Paper API returned HTTP ${res.status}`;
      throw new AlpacaApiError(res.status, msg);
    }

    return parsed as T;
  }

  async function getOrderByClientOrderId(clientOrderId: string): Promise<any | null> {
    const qs = new URLSearchParams({ client_order_id: clientOrderId });
    try {
      return await alpacaRequest<any>(`/v2/orders:by_client_order_id?${qs.toString()}`);
    } catch (error) {
      if (error instanceof AlpacaApiError && error.status === 404) return null;
      throw error;
    }
  }

  async function getStatus(verify = false) {
    const cfg = getConfig();
    if (!cfg.configured) {
      return {
        configured: false,
        mode: cfg.mode,
        paperEndpoint: cfg.paperEndpoint,
        paperViolation: Boolean(cfg.paperViolation),
        message: cfg.message,
      };
    }

    if (!verify) {
      return {
        configured: true,
        mode: cfg.mode,
        paperEndpoint: cfg.paperEndpoint,
        message: cfg.message,
      };
    }

    try {
      const acct = await alpacaRequest<any>('/v2/account');
      return {
        configured: true,
        verified: true,
        mode: cfg.mode,
        paperEndpoint: cfg.paperEndpoint,
        accountNumber: acct.account_number,
        accountStatus: acct.status,
        optionsApprovedLevel: toNum(acct.options_approved_level, 0),
        message: cfg.message,
      };
    } catch (err: any) {
      return {
        configured: true,
        verified: false,
        mode: cfg.mode,
        paperEndpoint: cfg.paperEndpoint,
        error: err?.message || 'Unable to verify Alpaca Paper credentials',
        message: cfg.message,
      };
    }
  }

  async function fetchAllOrders(status: 'all' | 'open' = 'all'): Promise<{ items: any[]; complete: boolean }> {
    const pageSize = 500;
    const maxPages = 20;
    const items: any[] = [];
    const seenCursors = new Set<string>();
    let beforeOrderId = '';

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const cursor = beforeOrderId ? `&before_order_id=${encodeURIComponent(beforeOrderId)}` : '';
      const page = await alpacaRequest<any[]>(
        `/v2/orders?status=${status}&limit=${pageSize}&direction=desc${cursor}`
      );
      const rows = Array.isArray(page) ? page : [];
      items.push(...rows);
      if (rows.length < pageSize) return { items, complete: true };

      const nextCursor = String(rows[rows.length - 1]?.id || '');
      if (!nextCursor || seenCursors.has(nextCursor)) {
        return { items, complete: false };
      }
      seenCursors.add(nextCursor);
      beforeOrderId = nextCursor;
    }

    // Do not silently label a capped history as complete.
    return { items, complete: false };
  }

  async function fetchAllFillActivities(): Promise<{ items: any[]; complete: boolean }> {
    const pageSize = 100;
    const maxPages = 100;
    const items: any[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let pageToken = '';

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const cursor = pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : '';
      const page = await alpacaRequest<any[]>(
        `/v2/account/activities/FILL?page_size=${pageSize}&direction=asc${cursor}`
      );
      const rows = Array.isArray(page) ? page : [];
      for (const row of rows) {
        const id = String(row?.id || '').trim();
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        items.push(row);
      }
      if (rows.length < pageSize) return { items, complete: true };

      const nextCursor = String(rows[rows.length - 1]?.id || '');
      if (!nextCursor || seenCursors.has(nextCursor)) {
        return { items, complete: false };
      }
      seenCursors.add(nextCursor);
      pageToken = nextCursor;
    }

    return { items, complete: false };
  }

  async function fetchAllOptionLifecycleActivities(): Promise<{ items: any[]; complete: boolean }> {
    const pageSize = 100;
    const maxPages = 100;
    const items: any[] = [];
    const seenActivityKeys = new Set<string>();
    const seenCursors = new Set<string>();
    let pageToken = '';

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const cursor = pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : '';
      const page = await alpacaRequest<any[]>(
        `/v2/account/activities?activity_types=OPASN,OPEXC,OPEXP,OPTRD,OPCA,OPCSH&page_size=${pageSize}&direction=asc${cursor}`
      );
      const rows = Array.isArray(page) ? page : [];
      for (const row of rows) {
        const id = String(row?.id || '').trim();
        const activityType = String(row?.activity_type || '').trim().toUpperCase();
        const symbol = String(row?.symbol || '').trim().toUpperCase();
        if (!id || !activityType) continue;
        // Alpaca reuses IDs across paired option and underlying rows, and across
        // OPCA remove/add rows. Type plus symbol is the stable row identity.
        const activityKey = [id, activityType, symbol].join('|');
        if (seenActivityKeys.has(activityKey)) continue;
        seenActivityKeys.add(activityKey);
        items.push(row);
      }
      if (rows.length < pageSize) return { items, complete: true };

      const nextCursor = String(rows[rows.length - 1]?.id || '');
      if (!nextCursor || seenCursors.has(nextCursor)) return { items, complete: false };
      seenCursors.add(nextCursor);
      pageToken = nextCursor;
    }

    return { items, complete: false };
  }

  async function getOrderHistorySnapshot(): Promise<{ orders: any[]; complete: boolean; fetchedAt: string }> {
    const history = await fetchAllOrders('all');
    return { orders: history.items, complete: history.complete, fetchedAt: new Date().toISOString() };
  }

  async function getPositionSnapshot(): Promise<{
    positions: any[];
    fetchedAt: string;
  }> {
    const positions = await alpacaRequest<any[]>('/v2/positions');
    if (!Array.isArray(positions)) {
      throw new AlpacaApiError(502, 'Alpaca returned an invalid positions snapshot.');
    }
    return { positions, fetchedAt: new Date().toISOString() };
  }

  async function getExecutionSnapshot(clientOrderId: string): Promise<{
    order: any | null;
    fills: any[];
    fillHistoryComplete: boolean;
  }> {
    const normalizedId = clientOrderId.trim();
    if (!normalizedId || normalizedId.length > 48) {
      throw new AlpacaApiError(400, 'client_order_id must be between 1 and 48 characters.');
    }
    const order = await getOrderByClientOrderId(normalizedId);
    if (!order) return { order: null, fills: [], fillHistoryComplete: false };
    if (String(order.client_order_id || '') !== normalizedId || !order.id) {
      throw new AlpacaApiError(502, 'Alpaca returned an order that does not match the requested client_order_id.');
    }

    const history = await fetchAllFillActivities();
    const fills = history.items.filter(fill => String(fill?.order_id || '') === String(order.id));
    return { order, fills, fillHistoryComplete: history.complete };
  }

  async function getOverview(): Promise<AlpacaOverviewResponse> {
    const cfg = getConfig();
    const fetchedAt = new Date().toISOString();
    if (!cfg.configured) {
      return {
        configured: false,
        mode: cfg.mode,
        paperEndpoint: cfg.paperEndpoint,
        paperViolation: Boolean(cfg.paperViolation),
        message: cfg.message,
        fetchedAt,
        account: null,
        positions: [],
        equityPositions: [],
        optionPositions: [],
        orders: [],
        fills: [],
        portfolioHistory: [],
        portfolioHistoryComplete: false,
        fillHistoryComplete: false,
        orderHistoryComplete: false,
        optionLifecycleActivities: [],
        optionLifecycleHistoryComplete: false,
      };
    }

    try {
      const [rawAccount, rawPositions, orderHistory, rawPortfolioHistory] = await Promise.all([
        alpacaRequest<any>('/v2/account'),
        alpacaRequest<any[]>('/v2/positions'),
        fetchAllOrders(),
        alpacaRequest<any>('/v2/account/portfolio/history?period=1A&timeframe=1D&intraday_reporting=extended_hours').catch(() => null),
      ]);
      let fillHistory: { items: any[]; complete: boolean } = { items: [], complete: false };
      let fillHistoryError: string | undefined;
      let optionLifecycleHistory: { items: any[]; complete: boolean } = { items: [], complete: false };
      let optionLifecycleHistoryError: string | undefined;
      const [fillResult, lifecycleResult] = await Promise.allSettled([
        fetchAllFillActivities(),
        fetchAllOptionLifecycleActivities(),
      ]);
      if (fillResult.status === 'fulfilled') {
        fillHistory = fillResult.value;
      } else {
        fillHistoryError = fillResult.reason instanceof Error
          ? fillResult.reason.message
          : 'Unable to retrieve Alpaca fill activities.';
      }
      if (lifecycleResult.status === 'fulfilled') {
        optionLifecycleHistory = lifecycleResult.value;
      } else {
        optionLifecycleHistoryError = lifecycleResult.reason instanceof Error
          ? lifecycleResult.reason.message
          : 'Unable to retrieve Alpaca option lifecycle activities.';
      }
      const rawOrders = orderHistory.items;
      const rawFills = fillHistory.items;
      const rawLifecycleActivities = optionLifecycleHistory.items;

      const equity = toNum(rawAccount?.equity);
      const lastEquity = toNum(rawAccount?.last_equity, equity);
      const dayPnl = Number((equity - lastEquity).toFixed(2));
      const dayPnlPct = lastEquity > 0 ? Number(((dayPnl / lastEquity) * 100).toFixed(2)) : 0;

      const account: AlpacaAccountSummary = {
        id: String(rawAccount?.id || ''),
        account_number: String(rawAccount?.account_number || ''),
        status: String(rawAccount?.status || 'UNKNOWN'),
        currency: String(rawAccount?.currency || 'USD'),
        cash: Number(toNum(rawAccount?.cash).toFixed(2)),
        buying_power: Number(toNum(rawAccount?.buying_power).toFixed(2)),
        options_buying_power: Number(toNum(rawAccount?.options_buying_power ?? rawAccount?.buying_power).toFixed(2)),
        options_approved_level: toNum(rawAccount?.options_approved_level ?? rawAccount?.options_trading_level, 0),
        equity: Number(equity.toFixed(2)),
        last_equity: Number(lastEquity.toFixed(2)),
        day_pnl: dayPnl,
        day_pnl_pct: dayPnlPct,
        pattern_day_trader: Boolean(rawAccount?.pattern_day_trader),
        trading_blocked: Boolean(rawAccount?.trading_blocked),
        account_blocked: Boolean(rawAccount?.account_blocked),
        trade_suspended_by_user: Boolean(rawAccount?.trade_suspended_by_user),
      };

      const positions: AlpacaPositionItem[] = (Array.isArray(rawPositions) ? rawPositions : []).map((p) => {
        const qtyNum = toNum(p?.qty);
        const side: 'long' | 'short' = p?.side === 'short' || qtyNum < 0 ? 'short' : 'long';
        const assetClass =
          p?.asset_class || (isOccOptionSymbol(String(p?.symbol || '')) ? 'us_option' : 'us_equity');
        return {
          asset_id: String(p?.asset_id || p?.symbol || ''),
          symbol: String(p?.symbol || '').toUpperCase(),
          asset_class: assetClass,
          qty: qtyNum,
          side,
          avg_entry_price: toNum(p?.avg_entry_price),
          current_price: toNum(p?.current_price),
          market_value: toNum(p?.market_value),
          cost_basis: toNum(p?.cost_basis),
          unrealized_pl: toNum(p?.unrealized_pl),
          unrealized_plpc: Number((toNum(p?.unrealized_plpc) * 100).toFixed(2)),
          change_today: Number((toNum(p?.change_today) * 100).toFixed(2)),
        };
      });

      const equityPositions = positions.filter((p) => p.asset_class !== 'us_option');
      const optionPositions = positions.filter((p) => p.asset_class === 'us_option');

      const orders: AlpacaOrderItem[] = (Array.isArray(rawOrders) ? rawOrders : []).map((o) => {
        const sym = String(o?.symbol || '').toUpperCase();
        const assetClass = o?.asset_class || (isOccOptionSymbol(sym) ? 'us_option' : 'us_equity');
        return {
          id: String(o?.id || ''),
          client_order_id: o?.client_order_id ? String(o.client_order_id) : undefined,
          symbol: sym,
          asset_class: assetClass,
          side: o?.side === 'sell' ? 'sell' : 'buy',
          qty: toNum(o?.qty),
          filled_qty: toNum(o?.filled_qty),
          filled_avg_price: toNullableNum(o?.filled_avg_price),
          type: String(o?.type || 'market'),
          time_in_force: String(o?.time_in_force || 'day'),
          limit_price: toNullableNum(o?.limit_price),
          stop_price: toNullableNum(o?.stop_price),
          status: String(o?.status || 'unknown'),
          submitted_at: String(o?.submitted_at || o?.created_at || ''),
          filled_at: o?.filled_at ? String(o.filled_at) : null,
        };
      });

      const historyTimestamps = Array.isArray(rawPortfolioHistory?.timestamp) ? rawPortfolioHistory.timestamp : [];
      const historyEquity = Array.isArray(rawPortfolioHistory?.equity) ? rawPortfolioHistory.equity : [];
      const portfolioHistory = historyTimestamps.map((timestamp: unknown, index: number) => ({
        timestamp: Number(timestamp),
        equity: toNum(historyEquity[index], NaN),
      })).filter((point: AlpacaPortfolioEquityPoint) =>
        Number.isFinite(point.timestamp) && Number.isFinite(point.equity) && point.equity > 0
      );

      const fills: AlpacaFillActivity[] = (Array.isArray(rawFills) ? rawFills : []).map((f) => ({
        id: String(f?.id || ''),
        order_id: String(f?.order_id || ''),
        symbol: String(f?.symbol || '').toUpperCase(),
        side: String(f?.side || 'buy'),
        qty: toNum(f?.qty),
        price: toNum(f?.price),
        transaction_time: String(f?.transaction_time || ''),
      }));

      const optionLifecycleActivities: AlpacaOptionLifecycleActivity[] = rawLifecycleActivities
        .map((activity) => ({
          id: String(activity?.id || ''),
          activity_type: String(activity?.activity_type || ''),
          activity_sub_type: String(activity?.activity_sub_type || activity?.activity_subtype || ''),
          date: String(activity?.date || ''),
          symbol: String(activity?.symbol || '').toUpperCase(),
          qty: toNum(activity?.qty),
          net_amount: toNum(activity?.net_amount),
          price: toNullableNum(activity?.price),
          status: String(activity?.status || 'unknown'),
          description: String(activity?.description || ''),
        }))
        .filter((activity) => activity.id && activity.activity_type);

      return {
        configured: true,
        mode: cfg.mode,
        paperEndpoint: cfg.paperEndpoint,
        message: cfg.message,
        fetchedAt,
        account,
        positions,
        equityPositions,
        optionPositions,
        orders,
        fills,
        portfolioHistory,
        portfolioHistoryComplete: portfolioHistory.length >= 1,
        ...(portfolioHistory.length < 1 ? { portfolioHistoryError: 'Alpaca daily equity history is unavailable for risk checks.' } : {}),
        fillHistoryComplete: fillHistory.complete,
        fillHistoryError,
        orderHistoryComplete: orderHistory.complete,
        optionLifecycleActivities,
        optionLifecycleHistoryComplete: optionLifecycleHistory.complete,
        optionLifecycleHistoryError,
      };
    } catch (err: any) {
      return {
        configured: true,
        mode: cfg.mode,
        paperEndpoint: cfg.paperEndpoint,
        message: cfg.message,
        fetchedAt,
        account: null,
        positions: [],
        equityPositions: [],
        optionPositions: [],
        orders: [],
        fills: [],
        portfolioHistory: [],
        portfolioHistoryComplete: false,
        portfolioHistoryError: err?.message || 'Failed to retrieve Alpaca portfolio history',
        fillHistoryComplete: false,
        orderHistoryComplete: false,
        optionLifecycleActivities: [],
        optionLifecycleHistoryComplete: false,
        optionLifecycleHistoryError: err?.message || 'Failed to retrieve Alpaca Paper overview',
        error: err?.message || 'Failed to retrieve Alpaca Paper overview',
      };
    }
  }

  async function getHistoricalEquityBars(params: {
    symbol: string;
    start: string;
    end: string;
    limit?: number;
  }): Promise<AlpacaHistoricalEquityBarsResult> {
    const symbol = String(params.symbol || '').trim().toUpperCase();
    if (!EQUITY_SYMBOL_REGEX.test(symbol) || FUTURES_OR_UNSUPPORTED_REGEX.test(symbol) || isOccOptionSymbol(symbol)) {
      throw new AlpacaApiError(400, 'Historical research data supports US equity/ETF symbols only.');
    }
    const start = String(params.start || '').trim();
    const end = String(params.end || '').trim();
    const startMs = Date.parse(start);
    const endMs = Date.parse(end);
    if (!start || !end || !Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
      throw new AlpacaApiError(400, 'start and end must be valid ISO-8601 timestamps with start earlier than end.');
    }
    if (!/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(start) || !/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(end)) {
      throw new AlpacaApiError(400, 'Historical research timestamps must include an explicit timezone.');
    }
    const requestedLimit = params.limit ?? 10000;
    if (!Number.isInteger(requestedLimit) || requestedLimit < 2 || requestedLimit > 10000) {
      throw new AlpacaApiError(400, 'Historical research limit must be an integer between 2 and 10000.');
    }
    const cfg = getConfig();
    if (!cfg.configured || !cfg.keyId || !cfg.secretKey) {
      throw new AlpacaApiError(503, 'Alpaca Paper credentials are unavailable for historical research data.');
    }

    const newYorkDate = (timestamp: number) => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(timestamp);
    if (newYorkDate(endMs) >= newYorkDate(now())) {
      throw new AlpacaApiError(400, 'Historical daily research range must end before the current New York calendar day to avoid partial bars.');
    }

    const bars: AlpacaHistoricalEquityBar[] = [];
    const seenTimestamps = new Set<number>();
    let pageToken = '';
    let complete = true;
    const maxPages = 10;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const query = new URLSearchParams({
        timeframe: '1Day',
        start,
        end,
        limit: String(requestedLimit),
        adjustment: 'all',
        feed: 'iex',
        sort: 'asc',
      });
      if (pageToken) query.set('page_token', pageToken);
      const response = await fetchFn(
        `${cfg.dataEndpoint}/v2/stocks/${encodeURIComponent(symbol)}/bars?${query.toString()}`,
        {
          headers: {
            'APCA-API-KEY-ID': cfg.keyId,
            'APCA-API-SECRET-KEY': cfg.secretKey,
            'Content-Type': 'application/json',
          },
        },
      );
      const rawText = await response.text();
      let body: any = null;
      try { body = rawText ? JSON.parse(rawText) : null; } catch { body = null; }
      if (!response.ok) {
        throw new AlpacaApiError(response.status, body?.message || body?.error ||
          `Alpaca historical stock-data API returned HTTP ${response.status}.`);
      }
      const pageBars = Array.isArray(body?.bars) ? body.bars : [];
      for (const raw of pageBars) {
        const timestampMs = Date.parse(String(raw?.t || ''));
        const open = toNullableNum(raw?.o);
        const high = toNullableNum(raw?.h);
        const low = toNullableNum(raw?.l);
        const close = toNullableNum(raw?.c);
        const volume = toNullableNum(raw?.v);
        if (!Number.isFinite(timestampMs) || open === null || high === null || low === null ||
            close === null || volume === null || timestampMs < startMs || timestampMs > endMs ||
            Math.min(open, high, low, close) <= 0 || volume < 0 ||
            high < Math.max(open, close, low) || low > Math.min(open, close, high)) {
          throw new AlpacaApiError(502, 'Alpaca returned malformed historical equity bars; research export aborted.');
        }
        if (seenTimestamps.has(timestampMs)) continue;
        seenTimestamps.add(timestampMs);
        bars.push({ timestampMs, open, high, low, close, volume });
      }
      const next = typeof body?.next_page_token === 'string' ? body.next_page_token : '';
      if (!next) {
        complete = true;
        break;
      }
      if (next === pageToken || pageIndex === maxPages - 1) {
        complete = false;
        break;
      }
      pageToken = next;
    }
    bars.sort((left, right) => left.timestampMs - right.timestampMs);
    for (let i = 1; i < bars.length; i++) {
      if (bars[i].timestampMs <= bars[i - 1].timestampMs) {
        throw new AlpacaApiError(502, 'Alpaca historical bars are not strictly chronological.');
      }
    }
    return {
      symbol,
      timeframe: '1Day',
      feed: 'iex',
      adjustment: 'all',
      timezone: 'UTC',
      fetchedAt: new Date(now()).toISOString(),
      start,
      end,
      bars,
      complete,
    };
  }

  async function getHistoricalOptionBars(params: {
    symbols: string[];
    start: string;
    end: string;
    timeframe: AlpacaHistoricalOptionBarsResult['timeframe'];
    feed: 'opra' | 'indicative';
    limit?: number;
  }): Promise<AlpacaHistoricalOptionBarsResult> {
    const symbols = [...new Set((params.symbols || []).map((symbol) => String(symbol).trim().toUpperCase()).filter(Boolean))];
    if (symbols.length < 1 || symbols.length > 100 || symbols.some((symbol) => !isOccOptionSymbol(symbol))) {
      throw new AlpacaApiError(400, 'Historical option bars require between 1 and 100 valid OCC contract symbols.');
    }
    const allowedTimeframes = new Set<AlpacaHistoricalOptionBarsResult['timeframe']>(['1Min', '5Min', '15Min', '30Min', '1Hour', '4Hour', '1Day', '1Week']);
    if (!allowedTimeframes.has(params.timeframe)) throw new AlpacaApiError(400, 'Unsupported historical option timeframe.');
    if (params.feed !== 'opra' && params.feed !== 'indicative') {
      throw new AlpacaApiError(400, 'Historical option data feed must be explicitly opra or indicative.');
    }
    const start = String(params.start || '').trim();
    const end = String(params.end || '').trim();
    const startMs = Date.parse(start);
    const endMs = Date.parse(end);
    const hasTimezone = (value: string) => /(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(value);
    if (!start || !end || !Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs || !hasTimezone(start) || !hasTimezone(end)) {
      throw new AlpacaApiError(400, 'Historical option start and end must be timezone-aware ISO-8601 timestamps with start before end.');
    }
    const requestedLimit = params.limit ?? 10000;
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 10000) {
      throw new AlpacaApiError(400, 'Historical option bar limit must be an integer between 1 and 10000.');
    }
    const cfg = getConfig();
    if (!cfg.configured || !cfg.keyId || !cfg.secretKey) {
      throw new AlpacaApiError(503, 'Alpaca Paper credentials are unavailable for historical option research data.');
    }
    const barsBySymbol: Record<string, AlpacaHistoricalOptionBar[]> = Object.fromEntries(symbols.map(symbol => [symbol, []]));
    const seen = new Set<string>();
    let pageToken = '';
    let complete = true;
    const maxPages = 20;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const query = new URLSearchParams({ symbols: symbols.join(','), timeframe: params.timeframe, start, end, limit: String(requestedLimit), sort: 'asc', feed: params.feed });
      if (pageToken) query.set('page_token', pageToken);
      const response = await fetchFn(cfg.dataEndpoint + '/v1beta1/options/bars?' + query.toString(), {
        headers: { 'APCA-API-KEY-ID': cfg.keyId, 'APCA-API-SECRET-KEY': cfg.secretKey, 'Content-Type': 'application/json' },
      });
      const rawText = await response.text();
      let body: any = null;
      try { body = rawText ? JSON.parse(rawText) : null; } catch { body = null; }
      if (!response.ok) throw new AlpacaApiError(response.status, body?.message || body?.error || 'Alpaca historical option-data API returned HTTP ' + response.status + '.');
      const rawBars = body?.bars && typeof body.bars === 'object' && !Array.isArray(body.bars) ? body.bars : {};
      for (const [rawSymbol, rows] of Object.entries(rawBars)) {
        const symbol = String(rawSymbol).toUpperCase();
        if (!symbols.includes(symbol) || !Array.isArray(rows)) throw new AlpacaApiError(502, 'Alpaca returned an unexpected symbol or malformed historical option bars; research export aborted.');
        for (const raw of rows as any[]) {
          const timestampMs = Date.parse(String(raw?.t || ''));
          const open = toNullableNum(raw?.o); const high = toNullableNum(raw?.h); const low = toNullableNum(raw?.l); const close = toNullableNum(raw?.c);
          const volume = toNullableNum(raw?.v); const tradeCount = toNullableNum(raw?.n); const vwap = toNullableNum(raw?.vw);
          if (!Number.isFinite(timestampMs) || open === null || high === null || low === null || close === null || volume === null ||
              timestampMs < startMs || timestampMs > endMs || Math.min(open, high, low, close) < 0 || volume < 0 ||
              high < Math.max(open, close, low) || low > Math.min(open, close, high) ||
              (tradeCount !== null && (!Number.isInteger(tradeCount) || tradeCount < 0)) || (vwap !== null && vwap < 0)) {
            throw new AlpacaApiError(502, 'Alpaca returned malformed historical option bars for ' + symbol + '; research export aborted.');
          }
          const key = symbol + '|' + timestampMs;
          if (seen.has(key)) continue;
          seen.add(key);
          barsBySymbol[symbol].push({ symbol, timestampMs, open, high, low, close, volume, tradeCount, vwap });
        }
      }
      const next = typeof body?.next_page_token === 'string' ? body.next_page_token : '';
      if (!next) { complete = true; break; }
      if (next === pageToken || pageIndex === maxPages - 1) { complete = false; break; }
      pageToken = next;
    }
    for (const symbol of symbols) {
      barsBySymbol[symbol].sort((a, b) => a.timestampMs - b.timestampMs);
      for (let i = 1; i < barsBySymbol[symbol].length; i++) {
        if (barsBySymbol[symbol][i].timestampMs <= barsBySymbol[symbol][i - 1].timestampMs) throw new AlpacaApiError(502, 'Alpaca historical option bars are not strictly chronological for ' + symbol + '.');
      }
    }
    return { symbols, timeframe: params.timeframe, feed: params.feed, fetchedAt: new Date(now()).toISOString(), start, end, barsBySymbol, complete };
  }
  async function getOptionSnapshots(params: {
    symbols: string[];
    feed?: 'opra' | 'indicative';
  }): Promise<{ feed: 'opra' | 'indicative'; fetchedAt: string; snapshots: AlpacaOptionSnapshotItem[] }> {
    const symbols = [...new Set((params.symbols || []).map((symbol) => String(symbol).trim().toUpperCase()).filter(Boolean))];
    if (symbols.length < 1 || symbols.length > 100 || symbols.some((symbol) => !isOccOptionSymbol(symbol))) {
      throw new AlpacaApiError(400, 'Option snapshots require between 1 and 100 valid OCC contract symbols.');
    }
    const feed = params.feed ?? 'opra';
    if (feed !== 'opra' && feed !== 'indicative') {
      throw new AlpacaApiError(400, 'Options market-data feed must be opra or indicative.');
    }
    const cfg = getConfig();
    if (!cfg.configured || !cfg.keyId || !cfg.secretKey) {
      throw new AlpacaApiError(503, 'Alpaca Paper credentials are unavailable for option quote validation.');
    }
    const fetchSnapshotsForFeed = async (targetFeed: 'opra' | 'indicative') => {
      const qs = new URLSearchParams({ symbols: symbols.join(','), feed: targetFeed });
      const response = await fetchFn(`${cfg.dataEndpoint}/v1beta1/options/snapshots?${qs.toString()}`, {
        headers: {
          'APCA-API-KEY-ID': cfg.keyId!,
          'APCA-API-SECRET-KEY': cfg.secretKey!,
          'Content-Type': 'application/json',
        },
      });
      const rawText = await response.text();
      let body: any = null;
      try { body = rawText ? JSON.parse(rawText) : null; } catch { body = null; }
      return { response, body };
    };

    let effectiveFeed: 'opra' | 'indicative' = feed;
    let { response, body } = await fetchSnapshotsForFeed(effectiveFeed);
    if (!response.ok && effectiveFeed === 'opra' && (response.status === 401 || response.status === 403)) {
      effectiveFeed = 'indicative';
      ({ response, body } = await fetchSnapshotsForFeed('indicative'));
    }
    if (!response.ok) {
      throw new AlpacaApiError(response.status, body?.message || body?.error ||
        `Alpaca options market-data API returned HTTP ${response.status}.`);
    }
    const rawSnapshots = body?.snapshots && typeof body.snapshots === 'object' ? body.snapshots : {};
    const fetchedAt = new Date(now()).toISOString();
    const snapshots = symbols.map((symbol): AlpacaOptionSnapshotItem => {
      const raw = rawSnapshots[symbol] || {};
      const quote = raw.latestQuote || null;
      const trade = raw.latestTrade || null;
      const bidPrice = toNullableNum(quote?.bp);
      const askPrice = toNullableNum(quote?.ap);
      const bidSize = Math.max(0, toNum(quote?.bs));
      const askSize = Math.max(0, toNum(quote?.as));
      const quoteTimestamp = typeof quote?.t === 'string' ? quote.t : null;
      const quoteTime = quoteTimestamp ? Date.parse(quoteTimestamp) : NaN;
      const quoteAgeMs = Number.isFinite(quoteTime) ? now() - quoteTime : null;
      const midpoint = bidPrice !== null && askPrice !== null ? (bidPrice + askPrice) / 2 : 0;
      const spreadPercent = midpoint > 0 && bidPrice !== null && askPrice !== null
        ? Number((((askPrice - bidPrice) / midpoint) * 100).toFixed(4))
        : null;
      let quoteStatus: AlpacaOptionSnapshotItem['quoteStatus'] = 'MISSING';
      if (quote) {
        if (quoteAgeMs === null || bidPrice === null || askPrice === null ||
            bidPrice <= 0 || askPrice < bidPrice || bidSize <= 0 || askSize <= 0) {
          quoteStatus = 'INVALID';
        } else if (quoteAgeMs < -5_000 || quoteAgeMs > 30_000) {
          quoteStatus = 'STALE';
        } else {
          quoteStatus = 'FRESH';
        }
      }
      return {
        symbol, feed: effectiveFeed, bidPrice, askPrice, bidSize, askSize, quoteTimestamp, quoteAgeMs, spreadPercent,
        delta: toNullableNum(raw.greeks?.delta),
        gamma: toNullableNum(raw.greeks?.gamma),
        theta: toNullableNum(raw.greeks?.theta),
        vega: toNullableNum(raw.greeks?.vega),
        impliedVolatility: toNullableNum(raw.impliedVolatility),
        tradePrice: toNullableNum(trade?.p),
        tradeSize: Math.max(0, toNum(trade?.s)),
        tradeTimestamp: typeof trade?.t === 'string' ? trade.t : null,
        quoteStatus,
        isUsable: quoteStatus === 'FRESH',
      };
    });

    const missingGreeksUnderlyings = new Set<string>();
    for (const snap of snapshots) {
      if (snap.quoteStatus === 'FRESH' && snap.delta === null) {
        const parsed = parseOccOptionFull(snap.symbol);
        if (parsed?.underlying) missingGreeksUnderlyings.add(parsed.underlying);
      }
    }
    if (missingGreeksUnderlyings.size > 0) {
      const spotByUnderlying = new Map<string, number>();
      await Promise.all(
        [...missingGreeksUnderlyings].map(async (underlying) => {
          const spot = await fetchSpotPriceForOptionGreeks(underlying);
          if (spot !== null && spot > 0) spotByUnderlying.set(underlying, spot);
        }),
      );
      const nowMs = now();
      for (const snap of snapshots) {
        if (snap.quoteStatus === 'FRESH' && snap.delta === null) {
          const parsed = parseOccOptionFull(snap.symbol);
          const spot = parsed ? spotByUnderlying.get(parsed.underlying) : undefined;
          if (spot && spot > 0) {
            const est = estimateBlackScholesOptionGreeks({
              symbol: snap.symbol,
              spotPrice: spot,
              bidPrice: snap.bidPrice,
              askPrice: snap.askPrice,
              impliedVolatility: snap.impliedVolatility,
              nowMs,
            });
            if (est) {
              snap.delta = est.delta;
              snap.gamma = snap.gamma ?? est.gamma;
              snap.theta = snap.theta ?? est.theta;
              snap.vega = snap.vega ?? est.vega;
              snap.impliedVolatility = snap.impliedVolatility ?? est.impliedVolatility;
            }
          }
        }
      }
    }

    return { feed: effectiveFeed, fetchedAt, snapshots };
  }

  async function getOptionContracts(params: {
    underlying: string;
    type?: 'put' | 'call';
    minDte?: number;
    maxDte?: number;
    maxStrike?: number;
    minStrike?: number;
    limit?: number;
  }): Promise<AlpacaOptionContractItem[]> {
    const underlying = params.underlying.trim().toUpperCase();
    if (!EQUITY_SYMBOL_REGEX.test(underlying) || FUTURES_OR_UNSUPPORTED_REGEX.test(underlying)) {
      throw new AlpacaApiError(400, `Unsupported Alpaca options underlying "${params.underlying}".`);
    }

    const now = Date.now();
    const minDte = Math.max(1, params.minDte ?? 4);
    const maxDte = Math.max(minDte + 1, params.maxDte ?? 21);
    const minDate = new Date(now + minDte * 86_400_000).toISOString().slice(0, 10);
    const maxDate = new Date(now + maxDte * 86_400_000).toISOString().slice(0, 10);

    const qs = new URLSearchParams({
      underlying_symbols: underlying,
      status: 'active',
      type: params.type === 'call' ? 'call' : 'put',
      expiration_date_gte: minDate,
      expiration_date_lte: maxDate,
      limit: String(Math.min(100, Math.max(1, params.limit ?? 40))),
    });
    if (params.maxStrike !== undefined && Number.isFinite(params.maxStrike)) {
      qs.set('strike_price_lte', String(params.maxStrike));
    }
    if (params.minStrike !== undefined && Number.isFinite(params.minStrike)) {
      qs.set('strike_price_gte', String(params.minStrike));
    }

    const json = await alpacaRequest<{ option_contracts?: any[] }>(`/v2/options/contracts?${qs.toString()}`);
    const list = Array.isArray(json?.option_contracts) ? json.option_contracts : [];
    return list
      .filter((c) => c?.tradable !== false)
      .map((c) => ({
        id: String(c.id || c.symbol),
        symbol: String(c.symbol || '').toUpperCase(),
        name: String(c.name || c.symbol || ''),
        underlying_symbol: String(c.underlying_symbol || underlying).toUpperCase(),
        expiration_date: String(c.expiration_date || ''),
        type: c.type === 'call' ? 'call' : 'put',
        strike_price: toNum(c.strike_price),
        close_price: toNullableNum(c.close_price),
        open_interest: toNullableNum(c.open_interest),
        tradable: c.tradable !== false,
      }));
  }

  async function submitOrder(
    rawInput: Partial<AlpacaOrderRequestInput>,
    lifecycle: OrderSubmissionLifecycleHooks = {},
  ) {
    const validated = validateOrderRequest(rawInput);
    if (!validated.ok) {
      throw new AlpacaApiError(400, validated.error);
    }
    const cfg = getConfig();
    if (!cfg.configured) throw new AlpacaApiError(503, cfg.message);

    // A direct caller that forgets to hand over the halt state would otherwise
    // submit straight past the kill switch, so the state is mandatory at the
    // service boundary rather than only in the HTTP route.
    if (!lifecycle?.tradingHalt) {
      throw new AlpacaApiError(
        503,
        'Server trading halt state is required; order submission is blocked until the kill switch state is supplied.',
      );
    }

    const clientOrderId = validated.payload.client_order_id;
    if (!clientOrderId) {
      throw new AlpacaApiError(400, 'client_order_id is required. Generate one stable ID per order intent and reuse it for every retry.');
    }

    // Resolve prior submissions before running risk checks or attempting another POST.
    const previouslySubmitted = await getOrderByClientOrderId(clientOrderId);
    if (previouslySubmitted) {
      const sameIntent =
        String(previouslySubmitted?.symbol || '').toUpperCase() === validated.payload.symbol &&
        String(previouslySubmitted?.side || '') === validated.payload.side &&
        toNum(previouslySubmitted?.qty, NaN) === validated.payload.qty &&
        String(previouslySubmitted?.type || '') === validated.payload.type &&
        String(previouslySubmitted?.time_in_force || '') === (validated.payload.time_in_force || 'day') &&
        toNullableNum(previouslySubmitted?.limit_price) === (validated.payload.limit_price ?? null) &&
        toNullableNum(previouslySubmitted?.stop_price) === (validated.payload.stop_price ?? null) &&
        String(previouslySubmitted?.order_class || 'simple') === String(validated.payload.order_class || 'simple') &&
        toNullableNum(previouslySubmitted?.take_profit?.limit_price) === (validated.payload.take_profit?.limit_price ?? null) &&
        toNullableNum(previouslySubmitted?.stop_loss?.stop_price) === (validated.payload.stop_loss?.stop_price ?? null) &&
        toNullableNum(previouslySubmitted?.stop_loss?.limit_price) === (validated.payload.stop_loss?.limit_price ?? null);
      if (!sameIntent) {
        throw new AlpacaApiError(409, 'client_order_id is already bound to a different order payload; use a new ID for a new order intent.');
      }
      return { order: previouslySubmitted, mode: 'PAPER' as const, isOption: validated.isOption, idempotentReplay: true };
    }

    // Resolve the broker account identity first, then acquire a persistent
    // account-scoped lease before taking the risk snapshot. Manual and bot
    // orders share the same Firestore CAS/fencing boundary.
    const initialAccount = await alpacaRequest<any>('/v2/account');
    const riskAccountId = String(initialAccount?.id || '').trim();
    if (!riskAccountId) {
      throw new AlpacaApiError(503, 'Alpaca account identity is unavailable; account-level risk serialization cannot be established.');
    }
    // Durable account-level serialization is mandatory at the service
    // boundary, not merely a route convention. Direct callers and future
    // adapters must not be able to submit around the Firestore reservation.
    if (!lifecycle.onAcquireAccountRiskLease ||
        !lifecycle.onVerifyAccountRiskLease ||
        !lifecycle.onReleaseAccountRiskLease ||
        !lifecycle.onListAccountRiskReservations ||
        !lifecycle.onReserveAccountRiskReservation ||
        !lifecycle.onSetAccountRiskReservationStatus ||
        !lifecycle.onRemoveAccountRiskReservation) {
      throw new AlpacaApiError(503, 'Persistent account-level risk serialization and durable reservation are required for every Alpaca order.');
    }
    const accountRiskLease = await lifecycle.onAcquireAccountRiskLease(riskAccountId);
    if (!accountRiskLease) {
      throw new AlpacaApiError(409, 'Another order is currently evaluating or submitting risk for this Alpaca account. Retry after that order is reconciled.');
    }
    let accountRiskReservationCreated = false;
    let brokerSubmissionAttempted = false;

    try {
      // The browser risk gate is advisory. Rebuild a fresh broker snapshot
      // only after the account-level lease has been acquired.
      const isShortPutSell = validated.isOption && validated.payload.side === 'sell' && /P\d{8}$/.test(validated.payload.symbol);
      const [rawAccount, rawPositions, openOrderHistory, rawHistory] = await Promise.all([
        alpacaRequest<any>('/v2/account'),
        alpacaRequest<any[]>('/v2/positions'),
        fetchAllOrders('open'),
        alpacaRequest<any>('/v2/account/portfolio/history?period=1A&timeframe=1D&intraday_reporting=extended_hours'),
      ]);
      if (String(rawAccount?.id || '').trim() !== riskAccountId) {
        throw new AlpacaApiError(409, 'Alpaca account identity changed while evaluating risk; order submission was blocked.');
      }
    if (!openOrderHistory.complete) {
      throw new AlpacaApiError(503, 'Open-order risk snapshot is incomplete; new entries are disabled until the full working-order set can be verified.');
    }
    const rawOpenOrders = openOrderHistory.items;
    const equity = toNum(rawAccount?.equity);
    const lastEquity = toNum(rawAccount?.last_equity, equity);
    const positions = (Array.isArray(rawPositions) ? rawPositions : []).map((p) => ({
      symbol: String(p?.symbol || '').toUpperCase(), asset_class: String(p?.asset_class || ''),
      qty: toNum(p?.qty), side: String(p?.side || ''), market_value: toNum(p?.market_value),
      option_max_loss_usd: String(p?.asset_class || '') === 'us_option' && toNum(p?.qty) > 0
        ? Math.max(Math.abs(toNum(p?.cost_basis, 0)), Math.abs(toNum(p?.market_value, 0)))
        : 0,
      current_price: toNum(p?.current_price, 0),
    }));
    const rawWorkingOrders = Array.isArray(rawOpenOrders) ? rawOpenOrders : [];
    // Count outstanding close-side quantities before allowing an additional exit.
    const heldPosition = positions.find((p) => p.symbol === validated.payload.symbol);
    const heldQty = Math.abs(Number(heldPosition?.qty) || 0);
    const positionSide = String(heldPosition?.side || (Number(heldPosition?.qty) < 0 ? 'short' : 'long'));
    const closeSide = positionSide === 'long' ? 'sell' : 'buy';
    const requestsClose = Boolean(
      heldPosition && heldQty > 0 &&
      ((positionSide === 'long' && validated.payload.side === 'sell') ||
       (positionSide === 'short' && validated.payload.side === 'buy'))
    );
    const pendingCloseQty = rawWorkingOrders
      .filter((o) => String(o?.symbol || '').toUpperCase() === validated.payload.symbol && o?.side === closeSide)
      .reduce((sum, o) => sum + Math.max(0, toNum(o?.qty) - toNum(o?.filled_qty)), 0);
    if (requestsClose && validated.payload.qty > Math.max(0, heldQty - pendingCloseQty)) {
      throw new AlpacaApiError(409, `Close quantity exceeds the remaining ${validated.payload.symbol} position after accounting for ${pendingCloseQty} shares/contracts already working to close.`);
    }
    const isRiskReducing = requestsClose && validated.payload.qty <= Math.max(0, heldQty - pendingCloseQty);
    const halt = evaluateOrderSubmissionGate({ ...lifecycle.tradingHalt, isRiskReducing });
    if (!halt.allowed) {
      throw new AlpacaApiError(423, halt.reason, halt.code);
    }
    const isOpeningShortPutSell = isShortPutSell && !isRiskReducing;
    const isOpeningShortCallSell = validated.isOption &&
      validated.payload.side === 'sell' &&
      /C\d{8}$/.test(validated.payload.symbol) &&
      !isRiskReducing;
    if (isOpeningShortCallSell) {
      throw new AlpacaApiError(409, 'Opening short calls are disabled: covered-call collateral and adjusted-deliverable risk are not certified by the current portfolio risk model.');
    }
    const isOpeningLongOptionBuy = validated.isOption &&
      validated.payload.side === 'buy' &&
      !isRiskReducing;

    // Price all opening/working long-option buys with a fresh OPRA ask when no
    // limit cap exists. An unpriceable working option order fails closed.
    const optionBuySymbols = new Set<string>();
    for (const order of rawWorkingOrders) {
      const symbol = String(order?.symbol || '').toUpperCase();
      const isOptionOrder = String(order?.asset_class || '') === 'us_option' || isOccOptionSymbol(symbol);
      const side = String(order?.side || '');
      const remaining = Math.max(0, toNum(order?.qty) - toNum(order?.filled_qty));
      const position = positions.find((item) => item.symbol === symbol);
      const positionSide = String(position?.side || (Number(position?.qty) < 0 ? 'short' : 'long'));
      const closesExisting = Boolean(position && remaining > 0 &&
        ((positionSide === 'short' && side === 'buy') || (positionSide === 'long' && side === 'sell')));
      if (isOptionOrder && side === 'buy' && remaining > 0 && !closesExisting && !toNullableNum(order?.limit_price)) {
        optionBuySymbols.add(symbol);
      }
    }
    if (isOpeningLongOptionBuy && validated.payload.limit_price === undefined) {
      optionBuySymbols.add(validated.payload.symbol);
    }
    const optionAskBySymbol = new Map<string, AlpacaOptionSnapshotItem>();
    if (optionBuySymbols.size > 0) {
      const askSnapshot = await getOptionSnapshots({ symbols: [...optionBuySymbols], feed: 'opra' });
      for (const quote of askSnapshot.snapshots) optionAskBySymbol.set(quote.symbol, quote);
    }
    const resolveLongOptionAsk = (symbol: string): number => {
      const quote = optionAskBySymbol.get(symbol);
      if (!quote || quote.quoteStatus !== 'FRESH' || !quote.isUsable ||
          quote.askPrice === null || quote.askPrice <= 0 || quote.askSize <= 0) {
        throw new AlpacaApiError(503, `A fresh, usable OPRA ask is required to price long-option exposure for ${symbol}.`);
      }
      return quote.askPrice;
    };

    // Every working equity order contributes remaining notional to gross exposure.
    // If no order price is known, use the held position mark or a fresh IEX trade;
    // inability to price a working order fails closed rather than understating exposure.
    const openOrders: PortfolioRiskOrder[] = await Promise.all(rawWorkingOrders.map(async (o) => {
      const symbol = String(o?.symbol || '').toUpperCase();
      const assetClass = String(o?.asset_class || '');
      const side = o?.side === 'sell' ? 'sell' as const : 'buy' as const;
      const remainingQty = Math.max(0, toNum(o?.qty) - toNum(o?.filled_qty));
      const limitPrice = toNullableNum(o?.limit_price);
      const stopPrice = toNullableNum(o?.stop_price);
      const isEquity = assetClass === 'us_equity' || /^[A-Z][A-Z0-9.\-]{0,9}$/.test(symbol);
      const isOptionOrder = assetClass === 'us_option' || isOccOptionSymbol(symbol);
      const heldPositionForOrder = positions.find((p) => p.symbol === symbol);
      const heldSideForOrder = String(heldPositionForOrder?.side ||
        (Number(heldPositionForOrder?.qty) < 0 ? 'short' : 'long'));
      const closesExistingOption = Boolean(heldPositionForOrder && remainingQty > 0 &&
        ((heldSideForOrder === 'short' && side === 'buy') ||
         (heldSideForOrder === 'long' && side === 'sell')));
      let estimatedExposureUsd: number | undefined;
      if (isEquity && remainingQty > 0) {
        const heldMark = positions.find((p) => p.symbol === symbol)?.current_price || 0;
        const referencePrice = limitPrice ?? stopPrice ?? (heldMark > 0 ? heldMark : await fetchLatestEquityPrice(symbol));
        estimatedExposureUsd = referencePrice * remainingQty;
      } else if (isOptionOrder && side === 'buy' && remainingQty > 0 && !closesExistingOption) {
        const premiumCap = limitPrice ?? resolveLongOptionAsk(symbol);
        estimatedExposureUsd = premiumCap * 100 * remainingQty;
      }
      return {
        symbol, asset_class: assetClass, side, qty: remainingQty,
        status: String(o?.status || ''), limit_price: limitPrice,
        ...(estimatedExposureUsd !== undefined ? { estimated_exposure_usd: estimatedExposureUsd } : {}),
      };
    }));
    const activeRiskReservations = await lifecycle.onListAccountRiskReservations(riskAccountId);
    for (const reservation of activeRiskReservations) {
      if (reservation.clientOrderId === clientOrderId) continue;
      const brokerOrder = rawWorkingOrders.find(order =>
        String(order?.client_order_id || '').trim() === reservation.clientOrderId
      );
      if (brokerOrder) {
        const orderMatchesReservation =
          String(brokerOrder.symbol || '').toUpperCase() === String(reservation.symbol || '').toUpperCase() &&
          String(brokerOrder.side || '').toLowerCase() === String(reservation.side || '').toLowerCase() &&
          Math.abs(toNum(brokerOrder.qty, NaN) - Number(reservation.qty)) <= 0.000001;
        if (orderMatchesReservation) {
          const filledQty = Math.max(0, toNum(brokerOrder.filled_qty));
          const signedFillQty = String(brokerOrder.side || reservation.side) === 'buy'
            ? filledQty : -filledQty;
          const held = positions.find(position => position.symbol === reservation.symbol);
          const brokerPositionQty = held
            ? (String(held.side) === 'short' ? -Math.abs(Number(held.qty)) : Math.abs(Number(held.qty)))
            : 0;
          const expectedPositionQty = Number(reservation.baselinePositionQty) + signedFillQty;
          // Broker order visibility alone is not enough: only stop counting the
          // reservation after the matching order's filled portion is reflected
          // in the position. A client-ID collision/payload mismatch retains the
          // original reservation as independent worst-case exposure.
          if (Number.isFinite(brokerPositionQty) &&
              Number.isFinite(expectedPositionQty) &&
              Math.abs(brokerPositionQty - expectedPositionQty) <= 0.000001) continue;
        }
      }
      openOrders.push({
        symbol: reservation.symbol,
        asset_class: reservation.assetClass,
        side: reservation.side,
        qty: reservation.qty,
        status: reservation.status === 'UNKNOWN' ? 'held' : 'new',
        limit_price: null,
        estimated_exposure_usd: reservation.exposureUsd,
      });
    }

    let proposedRiskExposureUsd = 0;
    if (isOpeningShortPutSell) {
      const match = validated.payload.symbol.match(/P(\d{8})$/);
      proposedRiskExposureUsd = match ? (Number(match[1]) / 1000) * 100 * validated.payload.qty : 0;
      if (!(proposedRiskExposureUsd > 0)) {
        throw new AlpacaApiError(400, 'Short-put strike collateral could not be calculated from the OCC symbol.');
      }
      openOrders.push({
        symbol: validated.payload.symbol, asset_class: 'us_option', side: 'sell' as const,
        qty: validated.payload.qty, status: 'new', limit_price: validated.payload.limit_price ?? null,
      });
    }
    if (isOpeningLongOptionBuy) {
      const premiumCap = validated.payload.limit_price ?? resolveLongOptionAsk(validated.payload.symbol);
      const longOptionRisk = evaluateLongOptionOrderRisk({
        symbol: validated.payload.symbol,
        contracts: validated.payload.qty,
        premiumPerShare: premiumCap,
        equity,
      });
      if (!longOptionRisk.allowed) {
        throw new AlpacaApiError(409, longOptionRisk.reason || 'Long-option maximum premium loss limit exceeded.');
      }
      proposedRiskExposureUsd = longOptionRisk.maxLossUsd;
      openOrders.push({
        symbol: validated.payload.symbol,
        asset_class: 'us_option',
        side: 'buy' as const,
        qty: validated.payload.qty,
        status: 'new',
        limit_price: validated.payload.limit_price ?? null,
        estimated_exposure_usd: longOptionRisk.maxLossUsd,
      });
    }
    if (!validated.isOption && !isRiskReducing) {
      const positionMark = positions.find((p) => p.symbol === validated.payload.symbol)?.current_price || 0;
      const orderReferencePrice = validated.payload.limit_price ?? validated.payload.stop_price ??
        (positionMark > 0 ? positionMark : await fetchLatestEquityPrice(validated.payload.symbol));
      proposedRiskExposureUsd = orderReferencePrice * validated.payload.qty;
      openOrders.push({
        symbol: validated.payload.symbol, asset_class: 'us_equity', side: validated.payload.side,
        qty: validated.payload.qty, status: 'new', limit_price: validated.payload.limit_price ?? null,
        estimated_exposure_usd: proposedRiskExposureUsd,
      });
    }
    // Enrich the pre-order gate with OPRA Vega/Theta for held OCC positions and
    // the proposed option order. Quotes already fetched for long-option pricing
    // are reused so a market buy does not trigger a duplicate snapshot request.
    let riskPositions: PortfolioRiskPosition[] = positions;
    const greeksBySymbol = new Map<string, AlpacaOptionSnapshotItem>(
      [...optionAskBySymbol].map(([symbol, quote]) => [symbol.toUpperCase(), quote]),
    );
    if (!isRiskReducing) {
      const heldOptionSymbols = [...new Set(
        positions.filter((position) => isOccOptionSymbol(position.symbol)).map((position) => position.symbol),
      )];
      const proposedOptionSymbol = validated.isOption ? validated.payload.symbol : null;
      const missingGreeksSymbols = [...new Set(
        [...heldOptionSymbols, ...(proposedOptionSymbol ? [proposedOptionSymbol] : [])],
      )].filter((symbol) => !greeksBySymbol.has(symbol));
      if (missingGreeksSymbols.length > 0) {
        try {
          for (let offset = 0; offset < missingGreeksSymbols.length; offset += 100) {
            const batch = await getOptionSnapshots({
              symbols: missingGreeksSymbols.slice(offset, offset + 100),
              feed: 'opra',
            });
            for (const quote of batch.snapshots) greeksBySymbol.set(quote.symbol.toUpperCase(), quote);
          }
        } catch {
          // Greeks are reporting-only; an OPRA outage must not change order admission.
        }
      }
      if (greeksBySymbol.size > 0) {
        riskPositions = applyOpraGreeksToRiskPositions(positions, greeksBySymbol.values());
        for (const order of openOrders) {
          const quote = greeksBySymbol.get(String(order.symbol || '').toUpperCase());
          if (!quote || quote.feed !== 'opra' || quote.quoteStatus !== 'FRESH') continue;
          order.vega = quote.vega;
          order.theta = quote.theta;
          const timestampMs = quote.quoteTimestamp ? Date.parse(quote.quoteTimestamp) : NaN;
          order.deltaTimestampMs = Number.isFinite(timestampMs) ? timestampMs : null;
        }
      }
    }
    const timestamps = Array.isArray(rawHistory?.timestamp) ? rawHistory.timestamp : [];
    const historyValues = Array.isArray(rawHistory?.equity) ? rawHistory.equity : [];
    const equityHistory = timestamps.map((timestamp: unknown, index: number) => ({
      timestamp: Number(timestamp), equity: toNum(historyValues[index], NaN),
    })).filter((point: AlpacaPortfolioEquityPoint) =>
      Number.isFinite(point.timestamp) && Number.isFinite(point.equity) && point.equity > 0
    );
    if (!isRiskReducing) {
      lifecycle.onRiskGateInput?.({ positions: riskPositions, openOrders });
      const riskReport = evaluatePortfolioRisk({
        account: {
          equity, day_pnl_pct: lastEquity > 0 ? ((equity - lastEquity) / lastEquity) * 100 : NaN,
          status: String(rawAccount?.status || 'UNKNOWN'),
          trading_blocked: Boolean(rawAccount?.trading_blocked),
          account_blocked: Boolean(rawAccount?.account_blocked),
          trade_suspended_by_user: Boolean(rawAccount?.trade_suspended_by_user),
        },
        positions: riskPositions, openOrders, equityHistory, fetchedAt: new Date().toISOString(),
      });
      if (!riskReport.allowNewEntries) {
        throw new AlpacaApiError(409, `Portfolio risk gate ${riskReport.status}: ${riskReport.reasons.join(' ')}`);
      }
    }
    if (isOpeningShortPutSell) {
      const cachedShortPutQuote = greeksBySymbol.get(validated.payload.symbol);
      const quoteSnapshot = cachedShortPutQuote
        ? { snapshots: [cachedShortPutQuote] }
        : await getOptionSnapshots({
          symbols: [validated.payload.symbol],
          feed: 'opra',
        });
      const quotePolicyError = validateShortPutEntryQuote(
        quoteSnapshot.snapshots[0],
        validated.payload.limit_price ?? null,
      );
      if (quotePolicyError) {
        throw new AlpacaApiError(409, quotePolicyError);
      }
      const orderRisk = evaluateShortPutOrderRisk({
        symbol: validated.payload.symbol, contracts: validated.payload.qty,
        premiumPerShare: validated.payload.limit_price ?? 0, equity,
      });
      if (!orderRisk.allowed) throw new AlpacaApiError(409, orderRisk.reason || 'Short-put per-trade loss limit exceeded.');
    }

    // Persist approval and reserve the full incremental risk before any broker side effect.
    await lifecycle.onRiskApproved?.();
    if (!isRiskReducing && proposedRiskExposureUsd > 0) {
      const heldForReservation = positions.find(position => position.symbol === validated.payload.symbol);
      const baselinePositionQty = heldForReservation
        ? (String(heldForReservation.side) === 'short'
          ? -Math.abs(Number(heldForReservation.qty))
          : Math.abs(Number(heldForReservation.qty)))
        : 0;
      const reserved = await lifecycle.onReserveAccountRiskReservation({
        accountId: riskAccountId,
        fencingToken: accountRiskLease.fencingToken,
        clientOrderId,
        symbol: validated.payload.symbol,
        assetClass: validated.isOption ? 'us_option' : 'us_equity',
        side: validated.payload.side,
        qty: validated.payload.qty,
        exposureUsd: proposedRiskExposureUsd,
        baselinePositionQty,
      });
      if (!reserved) {
        throw new AlpacaApiError(503, 'The worst-case order exposure could not be durably reserved in Firestore; broker submission is blocked.');
      }
      accountRiskReservationCreated = true;
    }
    await lifecycle.onSubmissionPending?.();

    // Re-check the fencing token after all Firestore writes and immediately
    // before POST. An expired/superseded lease can never submit a stale risk decision.
    if (!(await lifecycle.onVerifyAccountRiskLease(riskAccountId, accountRiskLease.fencingToken))) {
      throw new AlpacaApiError(409, 'Account-level risk lease expired or was superseded before broker submission.');
    }

    let order: any;
    try {
      brokerSubmissionAttempted = true;
      order = await alpacaRequest<any>('/v2/orders', {
        method: 'POST',
        body: JSON.stringify(validated.payload),
      });
    } catch (submissionError) {
      // A timeout or duplicate-ID response may arrive after broker acceptance.
      // Resolve using the same broker-enforced identifier; never mint a new one.
      try {
        const recovered = await getOrderByClientOrderId(clientOrderId);
        if (recovered) {
          const sameIntent =
            String(recovered?.symbol || '').toUpperCase() === validated.payload.symbol &&
            String(recovered?.side || '') === validated.payload.side &&
            toNum(recovered?.qty, NaN) === validated.payload.qty &&
            String(recovered?.type || '') === validated.payload.type &&
            String(recovered?.time_in_force || '') === (validated.payload.time_in_force || 'day') &&
            toNullableNum(recovered?.limit_price) === (validated.payload.limit_price ?? null) &&
            toNullableNum(recovered?.stop_price) === (validated.payload.stop_price ?? null) &&
            String(recovered?.order_class || 'simple') === String(validated.payload.order_class || 'simple') &&
            toNullableNum(recovered?.take_profit?.limit_price) === (validated.payload.take_profit?.limit_price ?? null) &&
            toNullableNum(recovered?.stop_loss?.stop_price) === (validated.payload.stop_loss?.stop_price ?? null) &&
            toNullableNum(recovered?.stop_loss?.limit_price) === (validated.payload.stop_loss?.limit_price ?? null);
          if (!sameIntent) {
            throw new AlpacaApiError(409, 'client_order_id is already bound to a different order payload; use a new ID for a new order intent.');
          }
          if (accountRiskReservationCreated && accountRiskLease && lifecycle.onSetAccountRiskReservationStatus) {
            const marked = await lifecycle.onSetAccountRiskReservationStatus({
              accountId: riskAccountId,
              clientOrderId,
              fencingToken: accountRiskLease.fencingToken,
              status: 'SUBMITTED',
              brokerOrderId: String(recovered.id),
            });
            if (!marked) throw new AlpacaApiError(503, 'Broker order was recovered but its durable risk reservation could not be marked SUBMITTED.');
          }
          return { order: recovered, mode: 'PAPER' as const, isOption: validated.isOption, idempotentReplay: true };
        }
      } catch (lookupError) {
        if (lookupError instanceof AlpacaApiError && lookupError.status === 409) throw lookupError;
        // Preserve the original failure. Caller must retry with the same client_order_id.
      }
      if (accountRiskReservationCreated && accountRiskLease) {
        if (submissionError instanceof AlpacaApiError &&
            [400, 401, 403, 404, 422].includes(submissionError.status) &&
            lifecycle.onRemoveAccountRiskReservation) {
          const removed = await lifecycle.onRemoveAccountRiskReservation({
            accountId: riskAccountId,
            clientOrderId,
            fencingToken: accountRiskLease.fencingToken,
          });
          accountRiskReservationCreated = !removed;
        } else if (lifecycle.onSetAccountRiskReservationStatus) {
          // Ambiguous timeout/5xx/network errors retain the complete reservation.
          await lifecycle.onSetAccountRiskReservationStatus({
            accountId: riskAccountId,
            clientOrderId,
            fencingToken: accountRiskLease.fencingToken,
            status: 'UNKNOWN',
          }).catch(() => false);
        }
      }
      throw submissionError;
    }
    if (accountRiskReservationCreated && accountRiskLease && lifecycle.onSetAccountRiskReservationStatus) {
      const marked = await lifecycle.onSetAccountRiskReservationStatus({
        accountId: riskAccountId,
        clientOrderId,
        fencingToken: accountRiskLease.fencingToken,
        status: 'SUBMITTED',
        brokerOrderId: String(order?.id || ''),
      });
      if (!marked) {
        throw new AlpacaApiError(503, 'Broker accepted the order but its durable risk reservation could not be marked SUBMITTED; reconcile by client_order_id.');
      }
    }
    return {
      order,
      mode: 'PAPER' as const,
      isOption: validated.isOption,
      idempotentReplay: false,
    };
    } finally {
      if (accountRiskReservationCreated && !brokerSubmissionAttempted &&
          accountRiskLease && lifecycle.onRemoveAccountRiskReservation) {
        const removed = await lifecycle.onRemoveAccountRiskReservation({
          accountId: riskAccountId,
          clientOrderId,
          fencingToken: accountRiskLease.fencingToken,
        });
        if (!removed) {
          throw new AlpacaApiError(503, 'Pre-submit account risk reservation could not be removed; new orders remain conservatively reserved.');
        }
      }
      if (accountRiskLease && lifecycle.onReleaseAccountRiskLease) {
        const released = await lifecycle.onReleaseAccountRiskLease(riskAccountId, accountRiskLease.fencingToken);
        if (!released) {
          throw new AlpacaApiError(503, 'Account-level risk lease could not be safely released; new orders remain blocked until the lease expires.');
        }
      }
    }
  }

  async function closePosition(
    symbol: string,
    opts: { qty?: number; percentage?: number; cancel_orders?: boolean } = {}
  ) {
    const cleanSym = symbol.trim().toUpperCase();
    if (!cleanSym) {
      throw new AlpacaApiError(400, 'Position symbol is required.');
    }
    const qs = new URLSearchParams();
    const isPartial =
      (opts.qty !== undefined && Number.isFinite(opts.qty) && opts.qty > 0) ||
      (opts.percentage !== undefined && Number.isFinite(opts.percentage) && opts.percentage > 0 && opts.percentage < 100);

    if (opts.qty !== undefined && Number.isFinite(opts.qty) && opts.qty > 0) {
      qs.set('qty', String(opts.qty));
    } else if (opts.percentage !== undefined && Number.isFinite(opts.percentage) && opts.percentage > 0 && opts.percentage < 100) {
      qs.set('percentage', String(opts.percentage));
    }

    if (opts.cancel_orders === true || (opts.cancel_orders !== false && !isPartial)) {
      qs.set('cancel_orders', 'true');
    }

    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const order = await alpacaRequest<any>(`/v2/positions/${encodeURIComponent(cleanSym)}${suffix}`, {
      method: 'DELETE',
    });
    return { order, mode: 'PAPER' as const };
  }

  async function cancelOrder(orderId: string) {
    const cleanId = orderId.trim();
    if (!cleanId) {
      throw new AlpacaApiError(400, 'Order ID is required.');
    }
    await alpacaRequest<any>(`/v2/orders/${encodeURIComponent(cleanId)}`, {
      method: 'DELETE',
    });
    return { cancelled: true, orderId: cleanId, mode: 'PAPER' as const };
  }

  return {
    getConfig,
    getStatus,
    getOverview,
    getExecutionSnapshot,
    getPositionSnapshot,
    getOrderHistorySnapshot,
    getOptionContracts,
    getOptionSnapshots,
    getHistoricalEquityBars,
    getHistoricalOptionBars,
    getLatestEquityTrade,
    submitOrder,
    closePosition,
    cancelOrder,
  };
}

export type AlpacaService = ReturnType<typeof createAlpacaService>;
