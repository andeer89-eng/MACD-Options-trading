import type { ShadowAssetClass } from './shadowInputManifest.ts';

const ACCOUNT_FIELDS = [
  'equity', 'buying_power', 'cash', 'portfolio_value', 'daytrade_count',
  'day_pnl', 'day_pnl_pct', 'options_buying_power', 'options_approved_level',
  'pattern_day_trader', 'status', 'trading_blocked', 'account_blocked',
  'trade_suspended_by_user', 'last_equity', 'currency',
] as const;

const POSITION_FIELDS = [
  'asset_id', 'symbol', 'exchange', 'asset_class', 'avg_entry_price', 'qty',
  'side', 'market_value', 'cost_basis', 'unrealized_pl', 'unrealized_plpc',
  'current_price', 'lastday_price', 'change_today',
] as const;

const ORDER_FIELDS = [
  'id', 'client_order_id', 'symbol', 'asset_class', 'qty', 'filled_qty',
  'filled_avg_price', 'order_class', 'order_type', 'type', 'side',
  'time_in_force', 'limit_price', 'stop_price', 'status', 'extended_hours',
  'submitted_at', 'filled_at', 'expired_at', 'canceled_at', 'failed_at',
  'updated_at', 'estimated_exposure_usd',
] as const;

function pick(source: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const object = source as Record<string, unknown>;
  return Object.fromEntries(keys.filter((key) => object[key] !== undefined).map((key) => [key, object[key]]));
}

function pickRows(source: unknown, keys: readonly string[]): Record<string, unknown>[] {
  return Array.isArray(source) ? source.map((row) => pick(row, keys)) : [];
}

/**
 * Whitelist only fields consumed by shadow risk/decision code. Broker account
 * identifiers, account numbers, credentials and unrelated private metadata are
 * intentionally excluded from the replay package.
 */
export function buildShadowBrokerSnapshot(overview: any, assetClass: ShadowAssetClass): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {
    configured: Boolean(overview?.configured),
    fetchedAt: overview?.fetchedAt || null,
    account: pick(overview?.account, ACCOUNT_FIELDS),
    equityPositions: pickRows(overview?.equityPositions, POSITION_FIELDS),
    positions: pickRows(overview?.positions, POSITION_FIELDS),
    orders: pickRows(overview?.orders, ORDER_FIELDS),
    portfolioHistory: Array.isArray(overview?.portfolioHistory)
      ? overview.portfolioHistory.map((point: any) => ({
          ...(point?.timestamp !== undefined ? { timestamp: point.timestamp } : {}),
          ...(point?.equity !== undefined ? { equity: point.equity } : {}),
        }))
      : [],
    orderHistoryComplete: overview?.orderHistoryComplete === true,
    portfolioHistoryComplete: overview?.portfolioHistoryComplete === true,
  };
  if (assetClass === 'OPTION') {
    snapshot.optionPositions = pickRows(overview?.optionPositions, POSITION_FIELDS);
    snapshot.fillHistoryComplete = overview?.fillHistoryComplete === true;
  }
  return snapshot;
}

export interface ShadowReplayInputs {
  schemaVersion: 1;
  assetClass: ShadowAssetClass;
  strategyVersion: string;
  capturedAt: string;
  config: unknown;
  brokerSnapshot: Record<string, unknown>;
  marketData: unknown;
  marketHealth: unknown;
}

export function buildShadowReplayInputs(input: Omit<ShadowReplayInputs, 'schemaVersion'>): ShadowReplayInputs {
  if (!input.strategyVersion.trim() || !Number.isFinite(Date.parse(input.capturedAt))) {
    throw new Error('Invalid shadow replay input metadata.');
  }
  return { schemaVersion: 1, ...input };
}
