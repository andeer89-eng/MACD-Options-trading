export type CboeIndexSymbol = 'VIX' | 'VIX9D' | 'VIX3M' | 'SKEW';

export interface CboeDelayedIndexQuote {
  symbol: CboeIndexSymbol;
  price: number;
  changeNominal: number | null;
  changePct: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  previousClose: number | null;
  sourceTimestamp: string | null;
  retrievedAt: string;
  latencyClass: 'CBOE_PUBLIC_DELAYED';
  executionEligible: false;
}

export interface CboeDelayedFetchResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

export type CboeFetch = (url: string, init?: {
  headers?: Record<string, string>;
  signal?: AbortSignal;
}) => Promise<CboeDelayedFetchResponse>;

const CBOE_INDEX_PATHS: Record<CboeIndexSymbol, string> = {
  VIX: '_VIX',
  VIX9D: '_VIX9D',
  VIX3M: '_VIX3M',
  SKEW: '_SKEW',
};

function finiteNumber(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

/**
 * Fetches Cboe's public delayed index quote JSON. This is an exchange-published
 * delayed feed, not a versioned/contractual real-time API and never execution data.
 * Unknown schema or missing quote values fail closed.
 */
export async function fetchCboeDelayedIndexQuote(
  symbol: CboeIndexSymbol,
  options: {
    fetchImpl?: CboeFetch;
    now?: () => number;
    timeoutMs?: number;
  } = {},
): Promise<CboeDelayedIndexQuote | null> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as CboeFetch);
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 4_000);
  try {
    const endpoint = CBOE_INDEX_PATHS[symbol];
    const response = await fetchImpl(
      `https://cdn.cboe.com/api/global/delayed_quotes/${endpoint}.json`,
      {
        headers: { Accept: 'application/json', 'User-Agent': 'MACD-Options-trading/1.0' },
        signal: controller.signal,
      },
    );
    if (!response.ok) return null;
    const payload = await response.json() as any;
    const data = payload?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

    const price = finiteNumber(data.current_price, data.price, data.last, data.last_price, data.close);
    if (price === null || price <= 0) return null;

    const changeNominal = finiteNumber(data.change, data.change_amount, data.net_change);
    let changePct = finiteNumber(data.change_percent, data.percent_change, data.change_pct);
    if (changePct === null && changeNominal !== null) {
      const previous = finiteNumber(data.previous_close, data.prev_close, data.previousClose);
      if (previous !== null && previous > 0) changePct = (changeNominal / previous) * 100;
    }

    const sourceTimestamp = normalizeTimestamp(
      data.last_trade_time ?? data.timestamp ?? data.updated_at ?? data.last_update,
    );

    return {
      symbol,
      price,
      changeNominal,
      changePct,
      dayHigh: finiteNumber(data.day_high, data.high),
      dayLow: finiteNumber(data.day_low, data.low),
      previousClose: finiteNumber(data.previous_close, data.prev_close, data.previousClose),
      sourceTimestamp,
      retrievedAt: new Date(now()).toISOString(),
      latencyClass: 'CBOE_PUBLIC_DELAYED',
      executionEligible: false,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
