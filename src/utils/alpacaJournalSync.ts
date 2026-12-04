import type { JournalEntry } from './tradeJournal.ts';
import type { AutomatedPosition, AutomatedTradeLog } from './automatedPortfolio.ts';
import { evaluateCboeOptionsConfluence } from './automatedPortfolio.ts';
import type { OptionsPosition, OptionsTradeLog, OptionsTradeRecord } from './optionsAutomatedPortfolio.ts';
import { getTradeExecutionRegime } from './marketSession.ts';
import { canTrade, calculateLevels, MasterPlanSettings, DataQuality } from './masterPlanCore.ts';
import { SP500_UNIVERSE } from '../data/sp500Universe.ts';
import { lookupGlobalCompany } from '../data/globalTickers.ts';
import type { MarketHealthReport } from './marketHealthEngine.ts';
import type { MarketStructuralSummary } from './marketStructuralContext.ts';
import {
  BotQueuedCandidate,
  mergeQueuedCandidatesWithMarketItems,
} from './botCandidateQueue.ts';
import type { ReversalCloseRequest } from './deterministicOrderPipeline.ts';
import {
  backfillEntryMarketContextFromHistory,
  buildEntryMarketContextFromReport,
  lookupEntryMarketContextSnapshot,
  type EntryMarketContext,
} from './entryMarketContext.ts';
import { queryMemoryForSetup, type ActiveMemoryState } from './activeLearningEngine.ts';

export interface AlpacaAccountDTO {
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
  trading_blocked?: boolean;
  account_blocked?: boolean;
  trade_suspended_by_user?: boolean;
}

export interface AlpacaPositionDTO {
  asset_id: string;
  symbol: string;
  asset_class: string;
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

export interface AlpacaOrderDTO {
  id: string;
  client_order_id?: string;
  symbol: string;
  asset_class: string;
  side: 'buy' | 'sell';
  qty: number;
  filled_qty: number;
  filled_avg_price: number | null;
  type: string;
  time_in_force: string;
  limit_price: number | null;
  stop_price: number | null;
  status: string;
  order_class?: string;
  legs?: Array<{
    symbol: string;
    side: 'buy' | 'sell';
    ratio_qty: number;
    position_intent?: string;
  }>;
  submitted_at: string;
  filled_at: string | null;
}

export interface AlpacaFillDTO {
  id: string;
  order_id: string;
  symbol: string;
  side: string;
  qty: number;
  price: number;
  transaction_time: string;
}

export interface AlpacaOptionLifecycleActivityDTO {
  id: string;
  activity_type: string;
  activity_sub_type?: string;
  date: string;
  symbol: string;
  qty: number;
  net_amount: number;
  price: number | null;
  status: string;
  description: string;
}

export type AlpacaOptionSettlementPreviewStatus =
  | 'PREVIEW_READY'
  | 'HISTORY_INCOMPLETE'
  | 'BROKER_SETTLEMENT_LEGS_NOT_VERIFIED'
  | 'SAME_DAY_ORDER_TIME_AMBIGUOUS'
  | 'SAME_DAY_LIFECYCLE_TIME_AMBIGUOUS'
  | 'SAME_DAY_UNDERLYING_ORDER_AMBIGUOUS'
  | 'SAME_DAY_UNDERLYING_LIFECYCLE_AMBIGUOUS'
  | 'OPTION_LOT_NOT_FOUND'
  | 'OPTION_LOT_QUANTITY_MISMATCH'
  | 'OPTION_LOT_PRICE_UNAVAILABLE'
  | 'CONTRACT_HISTORY_AMBIGUOUS'
  | 'OPTION_POSITION_STILL_OPEN'
  | 'EXPIRATION_NOT_CONFIRMED_BY_NEXT_DAY'
  | 'CASH_SETTLEMENT_LEG_MISSING_OR_AMBIGUOUS'
  | 'CASH_SETTLEMENT_AMOUNT_INVALID'
  | 'CASH_SETTLEMENT_SIGN_MISMATCH'
  | 'CASH_SETTLEMENT_CONTRACT_UNSUPPORTED'
  | 'OPTION_LOT_SIDE_AMBIGUOUS';

export interface AlpacaOptionSettlementLotAllocationDTO {
  openingOrderId: string;
  contracts: number;
  openingPremiumPerShare: number;
  premiumAmount: number;
  pricingSource: 'FILL_ACTIVITIES' | 'ORDER_FILLED_AVG_PRICE';
}

export interface AlpacaOptionSettlementPreviewDTO {
  activityId: string;
  date: string;
  optionSymbol: string;
  activityType: 'OPASN' | 'OPEXC' | 'OPEXP';
  settlementKind: 'UNDERLYING_DELIVERY' | 'CASH_SETTLEMENT' | 'WORTHLESS_EXPIRY';
  optionPositionSide: 'LONG' | 'SHORT' | null;
  contracts: number;
  underlyingSymbol: string;
  underlyingShareDelta: number;
  strikePrice: number;
  underlyingExecutionPrice: number;
  openingPremiumPerShare: number | null;
  premiumAmount: number | null;
  premiumCashDelta: number | null;
  effectiveUnderlyingPrice: number | null;
  combinedCashDeltaPreview: number | null;
  optionExitPrice: number | null;
  optionRealizedPnlPreview: number | null;
  settlementCashDelta: number | null;
  allocations: AlpacaOptionSettlementLotAllocationDTO[];
  pricingSources: Array<'FILL_ACTIVITIES' | 'ORDER_FILLED_AVG_PRICE'>;
  status: AlpacaOptionSettlementPreviewStatus;
  reasons: string[];
  feesIncluded: false;
  accountingApplied: false;
}

export interface AlpacaPortfolioEquityPointDTO { timestamp: number; equity: number; }

export interface AlpacaOverviewDTO {
  configured: boolean;
  mode: 'PAPER';
  paperEndpoint: string;
  paperViolation?: boolean;
  message: string;
  fetchedAt: string;
  account: AlpacaAccountDTO | null;
  positions: AlpacaPositionDTO[];
  equityPositions: AlpacaPositionDTO[];
  optionPositions: AlpacaPositionDTO[];
  orders: AlpacaOrderDTO[];
  fills: AlpacaFillDTO[];
  portfolioHistory?: AlpacaPortfolioEquityPointDTO[];
  portfolioHistoryComplete?: boolean;
  portfolioHistoryError?: string;
  fillHistoryComplete?: boolean;
  fillHistoryError?: string;
  orderHistoryComplete?: boolean;
  optionLifecycleActivities?: AlpacaOptionLifecycleActivityDTO[];
  optionLifecycleHistoryComplete?: boolean;
  optionLifecycleHistoryError?: string;
  optionLifecycleSettlementPreview?: AlpacaOptionSettlementPreviewDTO[];
  optionLifecycleSettlementPreviewIntegrityVerified?: boolean;
  optionLifecycleSettlementPreviewHistoryComplete?: boolean;
  optionLifecycleSettlementPreviewError?: string;
  error?: string;
}

export interface ParsedOccOption {
  isOption: boolean;
  underlying: string;
  expiration: string;
  expirationLabel: string;
  optionType: 'PUT' | 'CALL';
  strike: number;
  formattedContract: string;
}

const MONTH_NAMES = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

export function parseOccOptionSymbol(rawSymbol: string): ParsedOccOption {
  const sym = rawSymbol.trim().toUpperCase();
  const match = sym.match(/^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/);
  if (!match) {
    return {
      isOption: false,
      underlying: sym,
      expiration: '',
      expirationLabel: '',
      optionType: 'PUT',
      strike: 0,
      formattedContract: sym,
    };
  }
  const [, underlying, yy, mm, dd, cp, strikeRaw] = match;
  const year = 2000 + parseInt(yy, 10);
  const monthIdx = Math.max(0, Math.min(11, parseInt(mm, 10) - 1));
  const day = parseInt(dd, 10);
  const strike = Number((parseInt(strikeRaw, 10) / 1000).toFixed(2));
  const optionType: 'PUT' | 'CALL' = cp === 'C' ? 'CALL' : 'PUT';
  const expiration = `${year}-${mm}-${dd}`;
  const expirationLabel = `${dd} ${MONTH_NAMES[monthIdx]} ${year}`;
  const strikeLabel = Number.isInteger(strike) ? String(strike) : strike.toFixed(2);
  const formattedContract = `${underlying} ${dd}${MONTH_NAMES[monthIdx]}${yy} ${strikeLabel} ${optionType === 'PUT' ? 'P' : 'C'}`;

  return {
    isOption: true,
    underlying,
    expiration,
    expirationLabel,
    optionType,
    strike,
    formattedContract: day ? formattedContract : sym,
  };
}

function sanitizeSyncId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
}

interface LotState {
  id: string;
  openOrderId: string;
  closeOrderId?: string;
  symbol: string;
  isOption: boolean;
  side: 'LONG' | 'SHORT';
  qty: number;
  entryPrice: number;
  exitPrice?: number;
  entryTs: string;
  exitTs?: string;
  closed: boolean;
  openSource?: 'ORDER' | 'LIFECYCLE';
  closeSource?: 'ORDER' | 'LIFECYCLE';
  openLifecycleActivityId?: string;
  closeLifecycleActivityId?: string;
  lifecycleUnderlyingSymbol?: string;
  lifecyclePremiumAmount?: number;
  lifecycleEffectiveUnderlyingPrice?: number;
  lifecycleUnderlyingShareDelta?: number;
  lifecycleSettlementKind?: 'UNDERLYING_DELIVERY' | 'CASH_SETTLEMENT' | 'WORTHLESS_EXPIRY';
  lifecycleSettlementCashDelta?: number;
  lifecycleOptionExitPrice?: number;
  lifecycleOptionRealizedPnlPreview?: number;
}

interface AlpacaExecutionEvent {
  id: string;
  orderId: string;
  symbol: string;
  assetClass: string;
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  timestamp: string;
  source?: 'ORDER' | 'LIFECYCLE';
  lifecycleActivityId?: string;
  lifecycleUnderlyingSymbol?: string;
  lifecyclePremiumAmount?: number;
  lifecycleEffectiveUnderlyingPrice?: number;
  lifecycleUnderlyingShareDelta?: number;
  lifecycleSettlementKind?: 'UNDERLYING_DELIVERY' | 'CASH_SETTLEMENT' | 'WORTHLESS_EXPIRY';
  lifecycleSettlementCashDelta?: number;
  lifecycleOptionExitPrice?: number;
  lifecycleOptionRealizedPnlPreview?: number;
}

function isUsableLifecycleSettlementPreview(
  preview: AlpacaOptionSettlementPreviewDTO,
): boolean {
  const allocations = preview.allocations || [];
  const allocatedContracts = allocations.reduce(
    (sum, allocation) => sum + Number(allocation.contracts || 0),
    0,
  );
  const allocatedPremiumAmount = allocations.reduce(
    (sum, allocation) => sum +
      Number(allocation.contracts || 0) * Number(allocation.openingPremiumPerShare || 0) * 100,
    0,
  );
  const commonValid = preview.status === 'PREVIEW_READY' &&
    preview.accountingApplied === false &&
    preview.feesIncluded === false &&
    Boolean(preview.activityId && preview.optionSymbol) &&
    Number.isFinite(preview.contracts) && preview.contracts > 0 &&
    (preview.optionPositionSide === 'LONG' || preview.optionPositionSide === 'SHORT') &&
    Math.abs(allocatedContracts - preview.contracts) <= 0.00001 &&
    allocations.length > 0 &&
    allocations.every(allocation =>
      Boolean(allocation.openingOrderId) &&
      Number.isFinite(allocation.contracts) && allocation.contracts > 0 &&
      Number.isFinite(allocation.openingPremiumPerShare) && allocation.openingPremiumPerShare > 0 &&
      Number.isFinite(allocation.premiumAmount) &&
      Math.abs(allocation.premiumAmount -
        allocation.contracts * allocation.openingPremiumPerShare * 100) <= 0.01
    ) &&
    typeof preview.premiumAmount === 'number' &&
    Number.isFinite(preview.premiumAmount) &&
    Math.abs(preview.premiumAmount - allocatedPremiumAmount) <= 0.01;

  if (!commonValid) return false;

  if (preview.settlementKind === 'UNDERLYING_DELIVERY') {
    if (!preview.underlyingSymbol ||
        !Number.isFinite(preview.underlyingShareDelta) ||
        Math.abs(preview.underlyingShareDelta) <= 0.00001 ||
        !Number.isFinite(preview.underlyingExecutionPrice) ||
        preview.underlyingExecutionPrice <= 0 ||
        typeof preview.premiumCashDelta !== 'number' ||
        !Number.isFinite(preview.premiumCashDelta) ||
        typeof preview.effectiveUnderlyingPrice !== 'number' ||
        !Number.isFinite(preview.effectiveUnderlyingPrice) ||
        preview.effectiveUnderlyingPrice <= 0 ||
        typeof preview.optionExitPrice !== 'number' ||
        typeof preview.optionRealizedPnlPreview !== 'number' ||
        preview.settlementCashDelta !== null) return false;

    const expectedPremiumCashDelta = preview.optionPositionSide === 'SHORT'
      ? allocatedPremiumAmount
      : -allocatedPremiumAmount;
    const expectedEffectiveUnderlyingPrice =
      preview.underlyingExecutionPrice -
      Math.sign(preview.underlyingShareDelta) *
        expectedPremiumCashDelta / Math.abs(preview.underlyingShareDelta);
    const weightedOpeningPremium = allocatedPremiumAmount /
      (preview.contracts * 100);
    return Math.abs(preview.premiumCashDelta - expectedPremiumCashDelta) <= 0.01 &&
      Math.abs(preview.effectiveUnderlyingPrice - expectedEffectiveUnderlyingPrice) <= 0.0001 &&
      Math.abs(preview.optionExitPrice - weightedOpeningPremium) <= 0.0001 &&
      Math.abs(preview.optionRealizedPnlPreview) <= 0.01;
  }

  if (preview.settlementKind === 'CASH_SETTLEMENT') {
    if ((preview.activityType !== 'OPEXC' && preview.activityType !== 'OPASN') ||
        typeof preview.settlementCashDelta !== 'number' ||
        !Number.isFinite(preview.settlementCashDelta) ||
        Math.abs(preview.settlementCashDelta) <= 0.01 ||
        typeof preview.optionExitPrice !== 'number' ||
        !Number.isFinite(preview.optionExitPrice) ||
        preview.optionExitPrice <= 0 ||
        typeof preview.optionRealizedPnlPreview !== 'number' ||
        preview.underlyingSymbol !== '' ||
        preview.underlyingShareDelta !== 0 ||
        preview.effectiveUnderlyingPrice !== null ||
        preview.premiumCashDelta !== null) return false;

    if ((preview.optionPositionSide === 'LONG' && preview.settlementCashDelta <= 0) ||
        (preview.optionPositionSide === 'SHORT' && preview.settlementCashDelta >= 0)) return false;
    const expectedExitPrice = Math.abs(preview.settlementCashDelta) /
      (preview.contracts * 100);
    const expectedPnl = allocations.reduce((sum, allocation) => {
      const perShare = preview.optionPositionSide === 'LONG'
        ? expectedExitPrice - allocation.openingPremiumPerShare
        : allocation.openingPremiumPerShare - expectedExitPrice;
      return sum + perShare * allocation.contracts * 100;
    }, 0);
    return Math.abs(preview.optionExitPrice - expectedExitPrice) <= 0.0001 &&
      Math.abs(Number(preview.optionRealizedPnlPreview) - expectedPnl) <= 0.01;
  }

  if (preview.settlementKind === 'WORTHLESS_EXPIRY') {
    if (preview.activityType !== 'OPEXP' ||
        preview.optionExitPrice !== 0 ||
        typeof preview.optionRealizedPnlPreview !== 'number' ||
        preview.settlementCashDelta !== 0 ||
        preview.underlyingSymbol !== '' ||
        preview.underlyingShareDelta !== 0 ||
        preview.effectiveUnderlyingPrice !== null ||
        preview.premiumCashDelta !== null) return false;
    const expectedPnl = allocations.reduce((sum, allocation) => {
      const perShare = preview.optionPositionSide === 'LONG'
        ? -allocation.openingPremiumPerShare
        : allocation.openingPremiumPerShare;
      return sum + perShare * allocation.contracts * 100;
    }, 0);
    return Math.abs(preview.optionRealizedPnlPreview - expectedPnl) <= 0.01;
  }

  return false;
}

function buildAlpacaExecutionEvents(
  orders: AlpacaOrderDTO[],
  fills: AlpacaFillDTO[],
  fillHistoryComplete: boolean,
  settlementPreviews: AlpacaOptionSettlementPreviewDTO[] = [],
  settlementPreviewVerified = false
): AlpacaExecutionEvent[] {
  const orderById = new Map(orders.map((order) => [order.id, order]));
  const fillsByOrderId = new Map<string, AlpacaFillDTO[]>();
  const seenFillIds = new Set<string>();

  for (const fill of fills) {
    if (
      !fill.id ||
      !fill.order_id ||
      !fill.symbol ||
      !Number.isFinite(fill.qty) ||
      Math.abs(fill.qty) <= 0 ||
      !Number.isFinite(fill.price) ||
      fill.price <= 0 ||
      !fill.transaction_time ||
      seenFillIds.has(fill.id)
    ) {
      continue;
    }
    seenFillIds.add(fill.id);
    const group = fillsByOrderId.get(fill.order_id) || [];
    group.push(fill);
    fillsByOrderId.set(fill.order_id, group);
  }

  const events: AlpacaExecutionEvent[] = [];
  const handledOrderIds = new Set<string>();
  const addFillEvents = (orderId: string, group: AlpacaFillDTO[]) => {
    const order = orderById.get(orderId);
    for (const fill of group) {
      const side = String(fill.side).toLowerCase();
      if (!['buy', 'buy_to_cover', 'sell', 'sell_short'].includes(side)) continue;
      const symbol = fill.symbol.trim().toUpperCase();
      events.push({
        id: fill.id,
        orderId,
        symbol,
        assetClass: order?.asset_class || (parseOccOptionSymbol(symbol).isOption ? 'us_option' : 'us_equity'),
        side: side === 'buy' || side === 'buy_to_cover' ? 'buy' : 'sell',
        qty: Math.abs(fill.qty),
        price: fill.price,
        timestamp: fill.transaction_time,
        source: 'ORDER',
      });
    }
  };

  // Prefer activity-level fills when they reconcile exactly to the broker's
  // filled quantity. If the activity page is incomplete, use the order's
  // broker-reported weighted average instead of mixing partial fills with a
  // full-order aggregate (which would double-count executions).
  for (const order of orders) {
    const group = fillsByOrderId.get(order.id) || [];
    const fillQty = group.reduce((sum, fill) => sum + Math.abs(fill.qty), 0);
    const expectedQty = Math.abs(order.filled_qty);
    const tolerance = Math.max(0.00001, expectedQty * 0.000001);
    const fillsReconcile = group.length > 0 && (
      expectedQty <= 0 || Math.abs(fillQty - expectedQty) <= tolerance
    );

    if (fillsReconcile) {
      addFillEvents(order.id, group);
      handledOrderIds.add(order.id);
      continue;
    }

    if (expectedQty > 0 && order.filled_avg_price !== null && order.filled_avg_price > 0) {
      const symbol = order.symbol.trim().toUpperCase();
      events.push({
        id: `order-average:${order.id}`,
        orderId: order.id,
        symbol,
        assetClass: order.asset_class || (parseOccOptionSymbol(symbol).isOption ? 'us_option' : 'us_equity'),
        side: order.side,
        qty: expectedQty,
        price: order.filled_avg_price,
        timestamp: order.filled_at || order.submitted_at,
        source: 'ORDER',
      });
      handledOrderIds.add(order.id);
      continue;
    }

    if (group.length > 0 && fillHistoryComplete) {
      addFillEvents(order.id, group);
      handledOrderIds.add(order.id);
    }
  }

  // A complete activity history can contain executions whose orders are older
  // than the order-history pagination window. These fills remain authoritative.
  if (fillHistoryComplete) {
    for (const [orderId, group] of fillsByOrderId) {
      if (!handledOrderIds.has(orderId) && !orderById.has(orderId)) {
        addFillEvents(orderId, group);
      }
    }
  }

  // Only an integrity-verified preview can create local journal executions.
  // Lifecycle rows are derived from immutable broker evidence; no Alpaca
  // orders or fills are created.
  if (settlementPreviewVerified) {
    for (const preview of settlementPreviews || []) {
      if (!isUsableLifecycleSettlementPreview(preview)) continue;
      const timestamp = `${preview.date.slice(0, 10)}T23:59:59.999Z`;
      const lifecycleOrderId = `lifecycle:${preview.activityId}`;
      const common = {
        source: 'LIFECYCLE' as const,
        lifecycleActivityId: preview.activityId,
        lifecycleUnderlyingSymbol: preview.underlyingSymbol,
        lifecyclePremiumAmount: Number(preview.premiumAmount),
        lifecycleEffectiveUnderlyingPrice: preview.effectiveUnderlyingPrice ?? undefined,
        lifecycleUnderlyingShareDelta: preview.underlyingShareDelta,
        lifecycleSettlementKind: preview.settlementKind,
        lifecycleSettlementCashDelta: preview.settlementCashDelta ?? undefined,
        lifecycleOptionExitPrice: preview.optionExitPrice ?? undefined,
        lifecycleOptionRealizedPnlPreview: preview.optionRealizedPnlPreview ?? undefined,
        timestamp,
      };

      for (let index = 0; index < preview.allocations.length; index++) {
        const allocation = preview.allocations[index];
        const closePrice = preview.settlementKind === 'UNDERLYING_DELIVERY'
          ? allocation.openingPremiumPerShare
          : Number(preview.optionExitPrice);
        events.push({
          ...common,
          id: `lifecycle-option-close:${preview.activityId}:${index}`,
          orderId: lifecycleOrderId,
          symbol: preview.optionSymbol,
          assetClass: 'us_option',
          side: preview.optionPositionSide === 'SHORT' ? 'buy' : 'sell',
          qty: allocation.contracts,
          price: closePrice,
        });
      }

      if (preview.settlementKind === 'UNDERLYING_DELIVERY') {
        events.push({
          ...common,
          id: `lifecycle-underlying:${preview.activityId}`,
          orderId: lifecycleOrderId,
          symbol: preview.underlyingSymbol,
          assetClass: 'us_equity',
          side: preview.underlyingShareDelta > 0 ? 'buy' : 'sell',
          qty: Math.abs(preview.underlyingShareDelta),
          price: Number(preview.effectiveUnderlyingPrice),
        });
      }
    }
  }
  return events.sort((a, b) => {
    const timeDelta = new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
    if (Number.isFinite(timeDelta) && timeDelta !== 0) return timeDelta;
    const orderDelta = a.orderId.localeCompare(b.orderId);
    return orderDelta !== 0 ? orderDelta : a.id.localeCompare(b.id);
  });
}

function pairAlpacaOrdersFifo(
  orders: AlpacaOrderDTO[],
  fills: AlpacaFillDTO[] = [],
  fillHistoryComplete = false,
  settlementPreviews: AlpacaOptionSettlementPreviewDTO[] = [],
  settlementPreviewVerified = false
): LotState[] {
  const executions = buildAlpacaExecutionEvents(
    orders, fills, fillHistoryComplete, settlementPreviews, settlementPreviewVerified
  );
  const openQueues = new Map<string, LotState[]>();
  const completedByOrderPair = new Map<string, LotState>();

  for (const execution of executions) {
    const sym = execution.symbol.toUpperCase();
    const isOption = execution.assetClass === 'us_option' || parseOccOptionSymbol(sym).isOption;
    let remainingQty = Math.abs(execution.qty);
    const incomingDirection: 'LONG' | 'SHORT' = execution.side === 'buy' ? 'LONG' : 'SHORT';
    const queue = openQueues.get(sym) || [];

    // Match each execution against the actual opening fill lots in FIFO order.
    while (remainingQty > 0.00001 && queue.length > 0 && queue[0].side !== incomingDirection) {
      const head = queue[0];
      const matchedQty = Math.min(remainingQty, head.qty);
      const closedId = `alpaca_lot_${sanitizeSyncId(head.openOrderId)}_${sanitizeSyncId(execution.orderId)}`;
      const previous = completedByOrderPair.get(closedId);

      if (previous) {
        const combinedQty = previous.qty + matchedQty;
        previous.entryPrice = (previous.entryPrice * previous.qty + head.entryPrice * matchedQty) / combinedQty;
        previous.exitPrice = (
          (previous.exitPrice || 0) * previous.qty + execution.price * matchedQty
        ) / combinedQty;
        previous.qty = combinedQty;
        previous.exitTs = execution.timestamp;
        previous.closeSource = execution.source || 'ORDER';
        previous.closeLifecycleActivityId = execution.lifecycleActivityId;
        previous.lifecycleUnderlyingSymbol = execution.lifecycleUnderlyingSymbol;
        previous.lifecyclePremiumAmount = execution.lifecyclePremiumAmount;
        previous.lifecycleEffectiveUnderlyingPrice = execution.lifecycleEffectiveUnderlyingPrice;
        previous.lifecycleUnderlyingShareDelta = execution.lifecycleUnderlyingShareDelta;
        previous.lifecycleSettlementKind = execution.lifecycleSettlementKind;
        previous.lifecycleSettlementCashDelta = execution.lifecycleSettlementCashDelta;
        previous.lifecycleOptionExitPrice = execution.lifecycleOptionExitPrice;
        previous.lifecycleOptionRealizedPnlPreview = execution.lifecycleOptionRealizedPnlPreview;
      } else {
        completedByOrderPair.set(closedId, {
          id: closedId,
          openOrderId: head.openOrderId,
          closeOrderId: execution.orderId,
          symbol: sym,
          isOption: head.isOption,
          side: head.side,
          qty: matchedQty,
          entryPrice: head.entryPrice,
          exitPrice: execution.price,
          entryTs: head.entryTs,
          exitTs: execution.timestamp,
          closed: true,
          openSource: head.openSource || 'ORDER',
          closeSource: execution.source || 'ORDER',
          openLifecycleActivityId: head.openLifecycleActivityId,
          closeLifecycleActivityId: execution.lifecycleActivityId,
          lifecycleUnderlyingSymbol: execution.lifecycleUnderlyingSymbol,
          lifecyclePremiumAmount: execution.lifecyclePremiumAmount,
          lifecycleEffectiveUnderlyingPrice: execution.lifecycleEffectiveUnderlyingPrice,
          lifecycleUnderlyingShareDelta: execution.lifecycleUnderlyingShareDelta,
          lifecycleSettlementKind: execution.lifecycleSettlementKind,
          lifecycleSettlementCashDelta: execution.lifecycleSettlementCashDelta,
          lifecycleOptionExitPrice: execution.lifecycleOptionExitPrice,
          lifecycleOptionRealizedPnlPreview: execution.lifecycleOptionRealizedPnlPreview,
        });
      }

      remainingQty = Number((remainingQty - matchedQty).toFixed(6));
      head.qty = Number((head.qty - matchedQty).toFixed(6));
      if (head.qty <= 0.00001) queue.shift();
    }

    // Any excess execution opens/increases the position in the opposite direction.
    if (remainingQty > 0.00001) {
      queue.push({
        id: `alpaca_fill_lot_${sanitizeSyncId(execution.id)}`,
        openOrderId: execution.orderId,
        symbol: sym,
        isOption,
        side: incomingDirection,
        qty: remainingQty,
        entryPrice: execution.price,
        entryTs: execution.timestamp,
        closed: false,
        openSource: execution.source || 'ORDER',
        openLifecycleActivityId: execution.lifecycleActivityId,
        lifecycleUnderlyingSymbol: execution.lifecycleUnderlyingSymbol,
        lifecyclePremiumAmount: execution.lifecyclePremiumAmount,
        lifecycleEffectiveUnderlyingPrice: execution.lifecycleEffectiveUnderlyingPrice,
        lifecycleUnderlyingShareDelta: execution.lifecycleUnderlyingShareDelta,
        lifecycleSettlementKind: execution.lifecycleSettlementKind,
        lifecycleSettlementCashDelta: execution.lifecycleSettlementCashDelta,
        lifecycleOptionExitPrice: execution.lifecycleOptionExitPrice,
        lifecycleOptionRealizedPnlPreview: execution.lifecycleOptionRealizedPnlPreview,
      });
    }

    openQueues.set(sym, queue);
  }

  // Collapse remaining fills from the same opening order into a stable order-level
  // journal lot ID; completed lots retain distinct opening/closing order pairs.
  const openByOrder = new Map<string, LotState>();
  for (const queue of openQueues.values()) {
    for (const lot of queue) {
      const id = `alpaca_lot_${sanitizeSyncId(lot.openOrderId)}`;
      const previous = openByOrder.get(id);
      if (!previous) {
        openByOrder.set(id, { ...lot, id });
        continue;
      }
      const combinedQty = previous.qty + lot.qty;
      previous.entryPrice = (
        previous.entryPrice * previous.qty + lot.entryPrice * lot.qty
      ) / combinedQty;
      previous.qty = combinedQty;
      if (new Date(lot.entryTs).getTime() < new Date(previous.entryTs).getTime()) {
        previous.entryTs = lot.entryTs;
      }
    }
  }

  return [...completedByOrderPair.values(), ...openByOrder.values()];
}

export interface OptionLifecycleJournalReviewItem {
  entryId: string;
  symbol: string;
  entryDate: string;
  activityTypes: string[];
  reason:
    | 'SOURCE_HISTORY_INCOMPLETE'
    | 'FILL_HISTORY_INCOMPLETE'
    | 'ASSIGNMENT_NOT_ACCOUNTED'
    | 'EXERCISE_NOT_ACCOUNTED'
    | 'EXPIRATION_NOT_ACCOUNTED'
    | 'CORPORATE_ACTION_NOT_ACCOUNTED'
    | 'CASH_SETTLEMENT_NOT_ACCOUNTED'
    | 'OPTION_POSITION_MISSING_WITHOUT_CLOSE_FILL';
}

export interface OptionLifecycleJournalReview {
  historyComplete: boolean;
  pendingLotCount: number;
  pendingLots: OptionLifecycleJournalReviewItem[];
}

export interface JournalSyncResult {
  entries: JournalEntry[];
  addedCount: number;
  updatedCount: number;
  totalAlpacaEntries: number;
  optionLifecycleReview: OptionLifecycleJournalReview;
  optionLifecycleSettlementAppliedCount: number;
}

export function mapAlpacaOrdersToJournalEntries(
  orders: AlpacaOrderDTO[],
  positions: AlpacaPositionDTO[],
  existingEntries: JournalEntry[],
  marketHealth?: MarketHealthReport | null,
  fills: AlpacaFillDTO[] = [],
  fillHistoryComplete = true,
  optionLifecycleActivities: AlpacaOptionLifecycleActivityDTO[] = [],
  optionLifecycleHistoryComplete = false,
  settlementPreviews: AlpacaOptionSettlementPreviewDTO[] = [],
  settlementPreviewVerified = false
): JournalSyncResult {
  const appliedSettlementPreviews = settlementPreviewVerified
    ? settlementPreviews.filter(isUsableLifecycleSettlementPreview)
    : [];
  const lots = pairAlpacaOrdersFifo(
    orders,
    fills,
    fillHistoryComplete,
    appliedSettlementPreviews,
    settlementPreviewVerified
  );
  const existingById = new Map<string, JournalEntry>();
  const existingByOpenOrderTag = new Map<string, JournalEntry>();

  for (const e of existingEntries) {
    existingById.set(e.id, e);
    for (const tag of e.tags || []) {
      if (tag.startsWith('alpaca-order:')) {
        existingByOpenOrderTag.set(tag.slice('alpaca-order:'.length), e);
      }
    }
  }

  let addedCount = 0;
  let updatedCount = 0;
  const nextById = new Map<string, JournalEntry>(existingEntries.map((e) => [e.id, e]));
  const openLotIds = new Set(lots.filter((l) => !l.closed).map((l) => l.id));
  const assignedLotIds = new Set<string>();
  const openPositionSymbols = new Set(positions.map((p) => p.symbol.toUpperCase()));
  const pendingLifecycleReviews: OptionLifecycleJournalReviewItem[] = [];

  for (const lot of lots) {
    const parsedOpt = parseOccOptionSymbol(lot.symbol);
    const multiplier = lot.isOption ? 100 : 1;
    const posMatch = positions.find((p) => p.symbol.toUpperCase() === lot.symbol);

    const isLong = lot.side === 'LONG';
    let status: JournalEntry['status'] = 'OPEN';
    let realizedPnL: number | undefined;
    let pnlPercent: number | undefined;

    if (lot.closed && lot.exitPrice !== undefined) {
      const rawPnl = isLong
        ? (lot.exitPrice - lot.entryPrice) * lot.qty * multiplier
        : (lot.entryPrice - lot.exitPrice) * lot.qty * multiplier;
      realizedPnL = Number(rawPnl.toFixed(2));
      const costDenominator = Math.max(0.01, lot.entryPrice * lot.qty * multiplier);
      pnlPercent = Number(((rawPnl / costDenominator) * 100).toFixed(2));
      status = Math.abs(realizedPnL) < 0.5 ? 'BREAKEVEN' : realizedPnL > 0 ? 'CLOSED_WIN' : 'CLOSED_LOSS';
    }

    // An OPTION contract can disappear because of assignment, exercise, expiry,
    // cash settlement, or a corporate action. A missing broker position is not
    // proof of a zero-value close. Preserve the journal lot until a broker fill
    // or a separately validated lifecycle accounting event supplies the economics.
    const lifecycleRowsForLot = lot.isOption
      ? optionLifecycleActivities.filter((activity) => {
          const activitySymbol = String(activity.symbol || '').trim().toUpperCase();
          const activityDate = Date.parse(String(activity.date || ''));
          const entryTimestamp = Date.parse(lot.entryTs);
          return activitySymbol === lot.symbol &&
            Number.isFinite(activityDate) &&
            (!Number.isFinite(entryTimestamp) || activityDate >= entryTimestamp - 86_400_000);
        })
      : [];
    const lifecycleActivityTypes = [...new Set(
      lifecycleRowsForLot
        .map((activity) => String(activity.activity_type || '').trim().toUpperCase())
        .filter((type) => ['OPASN', 'OPEXC', 'OPEXP', 'OPCA', 'OPCSH'].includes(type))
    )].sort();
    const lifecyclePending = Boolean(lot.isOption && !lot.closed && !posMatch);
    let lifecyclePendingReason: OptionLifecycleJournalReviewItem['reason'] | null = null;
    if (lifecyclePending) {
      if (!optionLifecycleHistoryComplete) {
        lifecyclePendingReason = 'SOURCE_HISTORY_INCOMPLETE';
      } else if (!fillHistoryComplete) {
        lifecyclePendingReason = 'FILL_HISTORY_INCOMPLETE';
      } else if (lifecycleActivityTypes.includes('OPASN')) {
        lifecyclePendingReason = 'ASSIGNMENT_NOT_ACCOUNTED';
      } else if (lifecycleActivityTypes.includes('OPEXC')) {
        lifecyclePendingReason = 'EXERCISE_NOT_ACCOUNTED';
      } else if (lifecycleActivityTypes.includes('OPEXP')) {
        lifecyclePendingReason = 'EXPIRATION_NOT_ACCOUNTED';
      } else if (lifecycleActivityTypes.includes('OPCA')) {
        lifecyclePendingReason = 'CORPORATE_ACTION_NOT_ACCOUNTED';
      } else if (lifecycleActivityTypes.includes('OPCSH')) {
        lifecyclePendingReason = 'CASH_SETTLEMENT_NOT_ACCOUNTED';
      } else {
        lifecyclePendingReason = 'OPTION_POSITION_MISSING_WITHOUT_CLOSE_FILL';
      }
      pendingLifecycleReviews.push({
        entryId: `alpaca_lot_${sanitizeSyncId(lot.openOrderId)}`,
        symbol: lot.symbol,
        entryDate: lot.entryTs.slice(0, 10),
        activityTypes: lifecycleActivityTypes,
        reason: lifecyclePendingReason,
      });
    } else if (!lot.closed && !posMatch) {
      // Preserve the existing equity cleanup behaviour. OPTION lots are handled
      // separately above because contract removal is not itself an accounting event.
      const baseOpenId = `alpaca_lot_${sanitizeSyncId(lot.openOrderId)}`;
      if (nextById.has(baseOpenId) && nextById.get(baseOpenId)?.status === 'OPEN') {
        nextById.delete(baseOpenId);
        updatedCount++;
      }
      continue;
    }

    const entryDate = lot.entryTs.slice(0, 10);
    const exitDate = lot.exitTs ? lot.exitTs.slice(0, 10) : undefined;
    const baseOpenId = `alpaca_lot_${sanitizeSyncId(lot.openOrderId)}`;
    const canUpgradeBaseOpen =
      lot.closed && !openLotIds.has(baseOpenId) && !assignedLotIds.has(baseOpenId) && existingById.has(baseOpenId);
    const matchedByTag = existingByOpenOrderTag.get(lot.openOrderId);
    const matchedOpen =
      existingById.get(lot.id) ||
      (canUpgradeBaseOpen ? existingById.get(baseOpenId) : undefined) ||
      (matchedByTag && !assignedLotIds.has(matchedByTag.id) && (!lot.closed || !openLotIds.has(matchedByTag.id))
        ? matchedByTag
        : undefined);

    const targetId = canUpgradeBaseOpen ? baseOpenId : matchedOpen?.id || lot.id;
    assignedLotIds.add(targetId);

    const retainedTags = (matchedOpen?.tags || []).filter((tag) =>
      tag !== 'OPTION_LIFECYCLE_ACCOUNTING_PENDING' &&
      !tag.startsWith('option-lifecycle-review:')
    );
    const tags = Array.from(
      new Set([
        ...retainedTags,
        'Alpaca Paper',
        lot.isOption ? 'Alpaca Options' : 'Alpaca Equity',
        ...(lot.openSource === 'LIFECYCLE'
          ? [`alpaca-lifecycle:${lot.openLifecycleActivityId || lot.openOrderId.replace(/^lifecycle:/, '')}`]
          : [`alpaca-order:${lot.openOrderId}`]),
        ...(lot.closeOrderId
          ? lot.closeSource === 'LIFECYCLE'
            ? [`alpaca-lifecycle-close:${lot.closeLifecycleActivityId || lot.closeOrderId.replace(/^lifecycle:/, '')}`]
            : [`alpaca-close:${lot.closeOrderId}`]
          : []),
        ...(lot.closeSource === 'LIFECYCLE' && lot.closeLifecycleActivityId
          ? lot.lifecycleSettlementKind === 'CASH_SETTLEMENT'
            ? ['OPTION_LIFECYCLE_CASH_SETTLED', `option-lifecycle-cash-settlement:${lot.closeLifecycleActivityId}`]
            : lot.lifecycleSettlementKind === 'WORTHLESS_EXPIRY'
              ? ['OPTION_LIFECYCLE_EXPIRED_WORTHLESS', `option-lifecycle-expiry:${lot.closeLifecycleActivityId}`]
              : ['OPTION_LIFECYCLE_SETTLED', `option-lifecycle-settlement:${lot.closeLifecycleActivityId}`]
          : []),
        ...(lot.openSource === 'LIFECYCLE' && lot.openLifecycleActivityId
          ? ['OPTION_LIFECYCLE_UNDERLYING_DELIVERY', `option-lifecycle-underlying:${lot.openLifecycleActivityId}`]
          : []),
        ...(lifecyclePending && lifecyclePendingReason
          ? ['OPTION_LIFECYCLE_ACCOUNTING_PENDING', `option-lifecycle-review:${lifecyclePendingReason}`]
          : []),
      ])
    );

    const defaultNote = lot.isOption
      ? `Alpaca Paper ${lot.side} option ${parsedOpt.formattedContract} (${lot.qty} contract${lot.qty === 1 ? '' : 's'}) @ $${lot.entryPrice.toFixed(2)}${lot.exitPrice !== undefined ? ` -> closed @ $${lot.exitPrice.toFixed(2)}` : ''}.`
      : `Alpaca Paper ${lot.side} ${lot.qty} sh ${lot.symbol} @ $${lot.entryPrice.toFixed(2)}${lot.exitPrice !== undefined ? ` -> closed @ $${lot.exitPrice.toFixed(2)}` : ''}.`;

    const stopEstimate = isLong
      ? Number((lot.entryPrice * 0.96).toFixed(2))
      : Number((lot.entryPrice * 1.04).toFixed(2));
    const targetEstimate = isLong
      ? Number((lot.entryPrice * 1.08).toFixed(2))
      : Number((lot.entryPrice * 0.92).toFixed(2));

    const resolvedStop = matchedOpen?.stopLoss ?? stopEstimate;
    const riskPerUnit = Math.abs(lot.entryPrice - resolvedStop);
    const initialRiskDollars =
      riskPerUnit > 0 ? Number((riskPerUnit * lot.qty * multiplier).toFixed(2)) : null;

    const entryMarketContext: EntryMarketContext | null =
      matchedOpen?.entryMarketContext ||
      lookupEntryMarketContextSnapshot({
        orderId: lot.openOrderId,
        symbol: lot.symbol,
        entryDate,
      }) ||
      (marketHealth
        ? backfillEntryMarketContextFromHistory(entryDate, marketHealth, {
            initialRiskDollars,
            assetMode: lot.isOption ? 'OPTIONS' : 'EQUITY',
          })
        : null);

    const noteBase = matchedOpen?.notes || defaultNote;
    const pendingNote = lifecyclePending && lifecyclePendingReason
      ? `[OPTION LIFECYCLE ACCOUNTING PENDING: ${lifecyclePendingReason}] Alpaca no longer reports this contract, but no fill-level close price and complete economic settlement have been established. The lot is retained without an estimated exit price or realized P&L.`
      : '';
    const resolvedPendingNote = !lifecyclePending && lot.closed &&
      lot.closeSource !== 'LIFECYCLE' &&
      (matchedOpen?.tags || []).includes('OPTION_LIFECYCLE_ACCOUNTING_PENDING')
      ? '[OPTION LIFECYCLE REVIEW RESOLVED] A broker closing fill is now present; realized P&L is calculated from broker fill prices.'
      : '';
    const lifecycleCloseNote = lot.closeSource === 'LIFECYCLE' && lot.closeLifecycleActivityId
      ? lot.isOption
        ? lot.lifecycleSettlementKind === 'CASH_SETTLEMENT'
          ? `[OPTION LIFECYCLE CASH SETTLED: ${lot.closeLifecycleActivityId}] Broker cash deliverable ${(lot.lifecycleSettlementCashDelta ?? 0) >= 0 ? 'credited' : 'debited'} ${Math.abs(lot.lifecycleSettlementCashDelta ?? 0).toFixed(2)}; option lot closed at ${(lot.lifecycleOptionExitPrice ?? lot.exitPrice ?? 0).toFixed(4)} per contract share. Previewed realized P&L ${(lot.lifecycleOptionRealizedPnlPreview ?? 0).toFixed(2)}. Fees excluded.`
          : lot.lifecycleSettlementKind === 'WORTHLESS_EXPIRY'
            ? `[OPTION LIFECYCLE EXPIRED WORTHLESS: ${lot.closeLifecycleActivityId}] Broker OPEXP confirms out-of-the-money expiry; option lot closed at zero and the opening premium is realized as ${(lot.lifecycleOptionRealizedPnlPreview ?? 0) >= 0 ? 'income' : 'loss'} of ${Math.abs(lot.lifecycleOptionRealizedPnlPreview ?? 0).toFixed(2)}. Fees excluded.`
            : `[OPTION LIFECYCLE SETTLED: ${lot.closeLifecycleActivityId}] Assignment/exercise transferred this option lot's opening premium into ${lot.lifecycleUnderlyingSymbol || 'the underlying'} share basis/proceeds. The option lot is closed at its own opening premium with zero standalone P&L to prevent double-counting. Fees are excluded.`
        : `[OPTION LIFECYCLE UNDERLYING SETTLEMENT: ${lot.closeLifecycleActivityId}] Underlying share FIFO was settled at the premium-adjusted execution price of ${(lot.lifecycleEffectiveUnderlyingPrice ?? lot.exitPrice ?? 0).toFixed(4)} per share. Fees are excluded.`
      : '';
    const lifecycleOpenNote = lot.openSource === 'LIFECYCLE' && lot.openLifecycleActivityId
      ? lot.lifecycleUnderlyingShareDelta !== undefined && lot.lifecycleUnderlyingShareDelta < 0
        ? `[OPTION LIFECYCLE UNDERLYING DELIVERY: ${lot.openLifecycleActivityId}] Underlying shares were sold/opened short at premium-adjusted proceeds of ${(lot.lifecycleEffectiveUnderlyingPrice ?? lot.entryPrice).toFixed(4)} per share. Fees are excluded.`
        : `[OPTION LIFECYCLE UNDERLYING DELIVERY: ${lot.openLifecycleActivityId}] Underlying shares were acquired at the premium-adjusted basis of ${(lot.lifecycleEffectiveUnderlyingPrice ?? lot.entryPrice).toFixed(4)} per share. Fees are excluded.`
      : '';
    const notes = pendingNote
      ? (noteBase.includes(pendingNote) ? noteBase : `${noteBase} ${pendingNote}`)
      : lifecycleCloseNote && !noteBase.includes(lifecycleCloseNote)
        ? `${noteBase} ${lifecycleCloseNote}`
        : lifecycleOpenNote && !noteBase.includes(lifecycleOpenNote)
          ? `${noteBase} ${lifecycleOpenNote}`
          : resolvedPendingNote && !noteBase.includes(resolvedPendingNote)
            ? `${noteBase} ${resolvedPendingNote}`
            : noteBase;

    const nextEntry: JournalEntry = {
      id: targetId,
      symbol: lot.symbol.slice(0, 20),
      companyName: matchedOpen?.companyName || (lot.isOption ? `${parsedOpt.underlying} Option` : lot.symbol),
      setupType: matchedOpen?.setupType || (isLong ? 'BULLISH_TRIPLE' : 'BEARISH_TRIPLE'),
      timeframe: matchedOpen?.timeframe || '1d',
      status,
      entryDate,
      exitDate,
      entryPrice: Number(lot.entryPrice.toFixed(2)),
      exitPrice: lot.exitPrice !== undefined ? Number(lot.exitPrice.toFixed(2)) : undefined,
      stopLoss: resolvedStop,
      targetPrice: matchedOpen?.targetPrice ?? targetEstimate,
      quantity: lot.qty,
      realizedPnL,
      pnlPercent,
      entryScreenshotUrl: matchedOpen?.entryScreenshotUrl,
      exitScreenshotUrl: matchedOpen?.exitScreenshotUrl,
      notes,
      tags,
      executionRating: matchedOpen?.executionRating ?? (status === 'CLOSED_WIN' ? 5 : 4),
      epochId: 'alpaca-paper',
      createdAt: matchedOpen?.createdAt || new Date(lot.entryTs).getTime() || Date.now(),
      entryMarketContext,
    };

    const prev = nextById.get(targetId);
    if (!prev) {
      addedCount++;
      nextById.set(targetId, nextEntry);
    } else if (
      prev.status !== nextEntry.status ||
      prev.quantity !== nextEntry.quantity ||
      prev.entryPrice !== nextEntry.entryPrice ||
      prev.entryDate !== nextEntry.entryDate ||
      prev.exitPrice !== nextEntry.exitPrice ||
      prev.realizedPnL !== nextEntry.realizedPnL ||
      prev.tags.length !== nextEntry.tags.length ||
      nextEntry.tags.some((tag) => !prev.tags.includes(tag)) ||
      prev.notes !== nextEntry.notes ||
      (!prev.entryMarketContext && Boolean(nextEntry.entryMarketContext))
    ) {
      updatedCount++;
      nextById.set(targetId, nextEntry);
    }
  }

  // Reconcile any stale fallback alpaca_pos_* entries that are either closed or superseded by order lots
  for (const [id, entry] of Array.from(nextById.entries())) {
    if (id.startsWith('alpaca_pos_') && entry.status === 'OPEN') {
      const sym = entry.symbol.toUpperCase();
      const hasOrderOpen = Array.from(nextById.values()).some(
        (other) => other.id !== id && other.symbol.toUpperCase() === sym && other.status === 'OPEN' && other.tags.includes('Alpaca Paper')
      );
      if (!openPositionSymbols.has(sym) || hasOrderOpen) {
        nextById.delete(id);
        updatedCount++;
      }
    }
  }

  // Also ensure any live Alpaca position whose opening order fell outside orders pagination window is tracked as OPEN
  for (const pos of positions) {
    const sym = pos.symbol.toUpperCase();
    const alreadyOpenTracked = Array.from(nextById.values()).some(
      (e) => e.symbol === sym && e.status === 'OPEN' && e.tags.includes('Alpaca Paper') && !e.id.startsWith('alpaca_pos_')
    );
    if (alreadyOpenTracked) continue;

    const fallbackId = `alpaca_pos_${sanitizeSyncId(pos.asset_id || sym)}`;
    const prev = nextById.get(fallbackId);
    const isOpt = pos.asset_class === 'us_option' || parseOccOptionSymbol(sym).isOption;
    const isLong = pos.side === 'long';
    const nextPosEntry: JournalEntry = {
      id: fallbackId,
      symbol: sym.slice(0, 20),
      companyName: isOpt ? `${parseOccOptionSymbol(sym).underlying} Option` : sym,
      setupType: isLong ? 'BULLISH_TRIPLE' : 'BEARISH_TRIPLE',
      timeframe: '1d',
      status: 'OPEN',
      entryDate: prev?.entryDate || new Date().toISOString().slice(0, 10),
      entryPrice: Number(pos.avg_entry_price.toFixed(2)),
      stopLoss: prev?.stopLoss ?? Number((pos.avg_entry_price * (isLong ? 0.96 : 1.04)).toFixed(2)),
      targetPrice: prev?.targetPrice ?? Number((pos.avg_entry_price * (isLong ? 1.08 : 0.92)).toFixed(2)),
      quantity: Math.abs(pos.qty),
      notes: prev?.notes || `Live Alpaca Paper position (${pos.side.toUpperCase()} ${Math.abs(pos.qty)} @ $${pos.avg_entry_price.toFixed(2)}).`,
      tags: Array.from(new Set([...(prev?.tags || []), 'Alpaca Paper', isOpt ? 'Alpaca Options' : 'Alpaca Equity'])),
      executionRating: prev?.executionRating ?? 4,
      epochId: 'alpaca-paper',
      createdAt: prev?.createdAt || Date.now(),
    };
    if (!prev) {
      addedCount++;
      nextById.set(fallbackId, nextPosEntry);
    } else if (prev.quantity !== nextPosEntry.quantity || prev.entryPrice !== nextPosEntry.entryPrice) {
      updatedCount++;
      nextById.set(fallbackId, nextPosEntry);
    }
  }

  const entries = Array.from(nextById.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const totalAlpacaEntries = entries.filter((e) => e.tags.includes('Alpaca Paper')).length;
  const uniquePendingReviews = [...new Map(
    pendingLifecycleReviews.map((review) => [review.entryId, review])
  ).values()];
  return {
    entries,
    addedCount,
    updatedCount,
    totalAlpacaEntries,
    optionLifecycleReview: {
      historyComplete: optionLifecycleHistoryComplete,
      pendingLotCount: uniquePendingReviews.length,
      pendingLots: uniquePendingReviews,
    },
    optionLifecycleSettlementAppliedCount: appliedSettlementPreviews.length,
  };
}

export function alpacaPositionsToAutomatedPositions(
  equityPositions: AlpacaPositionDTO[],
  orders: AlpacaOrderDTO[],
  scannerResults: any[] = [],
  asOf: Date = new Date()
): AutomatedPosition[] {
  return equityPositions.map((pos) => {
    const scanMatch = scannerResults.find((r) => r.symbol === pos.symbol);
    const matchingOrder = orders.find(
      (o) => o.symbol === pos.symbol && o.filled_qty > 0 && o.asset_class !== 'us_option'
    );
    const atr = Number(scanMatch?.atr) > 0 ? Number(scanMatch.atr) : Number((pos.current_price * 0.02).toFixed(2));
    const atrPct = pos.current_price > 0 ? Number(((atr / pos.current_price) * 100).toFixed(2)) : 2.0;
    const isBull = pos.side === 'long';
    const entryPrice = pos.avg_entry_price || pos.current_price;
    const stopDist = 1.5 * atr;
    const stopLoss = isBull ? Math.max(0.01, Number((entryPrice - stopDist).toFixed(2))) : Number((entryPrice + stopDist).toFixed(2));
    const target1 = isBull ? Number((entryPrice + stopDist * 1.5).toFixed(2)) : Number((entryPrice - stopDist * 1.5).toFixed(2));
    const target2 = isBull ? Number((entryPrice + stopDist * 2.8).toFixed(2)) : Number((entryPrice - stopDist * 2.8).toFixed(2));
    const entryDate = matchingOrder?.filled_at ? matchingOrder.filled_at.slice(0, 10) : asOf.toISOString().slice(0, 10);
    const absQty = Math.abs(pos.qty);

    return {
      id: `alpaca-eq-${pos.asset_id || pos.symbol}`,
      symbol: pos.symbol,
      companyName: scanMatch?.companyName || pos.symbol,
      sector: scanMatch?.sector || 'US Equities',
      direction: isBull ? 'BULLISH' : 'BEARISH',
      setupType: scanMatch?.setups?.[0]?.type?.replace(/_/g, ' ') || 'ALPACA PAPER EQUITY',
      entryDate,
      entryPrice: Number(entryPrice.toFixed(2)),
      currentPrice: Number(pos.current_price.toFixed(2)),
      initialShares: absQty,
      currentShares: absQty,
      stopLoss,
      trailingStop: stopLoss,
      target1,
      target2,
      target1Hit: isBull ? pos.current_price >= target1 : pos.current_price <= target1,
      target2Hit: isBull ? pos.current_price >= target2 : pos.current_price <= target2,
      atr: Number(atr.toFixed(2)),
      atrPercent: atrPct,
      qualityScore: Number(scanMatch?.setups?.[0]?.qualityScore || 80),
      unrealizedPnL: Number(pos.unrealized_pl.toFixed(2)),
      unrealizedPnLPercent: Number(pos.unrealized_plpc.toFixed(2)),
      trancheStage: 1,
      reasonOpened: `Live Alpaca Paper position (${pos.side.toUpperCase()} ${absQty} shares @ avg $${entryPrice.toFixed(2)}, Order ${matchingOrder?.id?.slice(0, 8) || 'API'}).`,
      cboeConfluence: evaluateCboeOptionsConfluence(pos.symbol, pos.current_price, isBull ? 'BULLISH' : 'BEARISH'),
      executionSession: getTradeExecutionRegime(pos.symbol, asOf).regime,
    };
  });
}

export function alpacaOrdersToAutomatedLogs(orders: AlpacaOrderDTO[]): AutomatedTradeLog[] {
  return orders
    .filter((o) => o.asset_class !== 'us_option' && !parseOccOptionSymbol(o.symbol).isOption)
    .map((o) => {
      const price = o.filled_avg_price ?? o.limit_price ?? 0;
      const qty = o.filled_qty > 0 ? o.filled_qty : o.qty;
      const ts = (o.filled_at || o.submitted_at || new Date().toISOString()).replace('T', ' ').slice(0, 16);
      return {
        id: `alpaca-log-${o.id}`,
        timestamp: ts,
        positionId: o.id,
        symbol: o.symbol,
        action: o.side === 'buy' ? 'OPEN' : 'FULL_EXIT',
        shares: qty,
        price: Number(price.toFixed(2)),
        reason: `Alpaca Paper ${o.side.toUpperCase()} ${qty} ${o.symbol} (${o.type.toUpperCase()} / ${o.status.toUpperCase()}) [${o.id}]`,
      };
    });
}

/**
 * Resolve the standard US equity-option market-close instant for an OCC
 * expiration date. Intl's IANA timezone database handles EST/EDT transitions;
 * no fixed UTC offset is assumed.
 */
export function getOptionExpirationMarketCloseMs(expirationDate: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expirationDate);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const targetLocalAsUtc = Date.UTC(year, month - 1, day, 16, 0, 0);
  if (new Date(targetLocalAsUtc).toISOString().slice(0, 10) !== expirationDate) return null;

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  // Iteratively solve UTC = desired local wall time - timezone offset.
  let candidateUtc = targetLocalAsUtc;
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(candidateUtc))
        .filter(part => part.type !== 'literal')
        .map(part => [part.type, Number(part.value)]),
    ) as Record<string, number>;
    const observedLocalAsUtc = Date.UTC(
      parts.year, parts.month - 1, parts.day,
      parts.hour, parts.minute, parts.second,
    );
    const correction = targetLocalAsUtc - observedLocalAsUtc;
    candidateUtc += correction;
    if (correction === 0) break;
  }
  return Number.isFinite(candidateUtc) ? candidateUtc : null;
}

export function alpacaPositionsToOptionsPositions(
  optionPositions: AlpacaPositionDTO[],
  orders: AlpacaOrderDTO[],
  profitTakePercent = 75,
  nowMs = Date.now(),
): OptionsPosition[] {
  return optionPositions.map((pos) => {
    const parsed = parseOccOptionSymbol(pos.symbol);
    const matchingOrder = orders.find((o) => o.symbol === pos.symbol && o.filled_qty > 0);
    const expMs = parsed.expiration ? (getOptionExpirationMarketCloseMs(parsed.expiration) ?? nowMs) : nowMs + 7 * 86_400_000;
    const dte = Math.max(0, Math.ceil((expMs - nowMs) / 86_400_000));
    const contracts = Math.max(1, Math.abs(pos.qty));
    const entryPrem = Number(pos.avg_entry_price.toFixed(2));
    const currentPrem = Number(pos.current_price.toFixed(2));
    const isShort = pos.side === 'short' || pos.qty < 0;
    const totalPrem = Number((entryPrem * contracts * 100).toFixed(2));

    return {
      id: `alpaca-opt-${pos.asset_id || pos.symbol}`,
      ticker: parsed.underlying,
      contract: pos.symbol,
      boughtSold: isShort ? 'Sold' : 'Bought',
      optionType: parsed.optionType,
      strike: parsed.strike,
      entryDate: matchingOrder?.filled_at ? matchingOrder.filled_at.slice(0, 10) : new Date(nowMs).toISOString().slice(0, 10),
      expirationDateStr: parsed.expiration,
      expirationLabel: parsed.expirationLabel || parsed.expiration,
      dteDaysRemaining: dte,
      contractsCount: contracts,
      entryPremiumPerContract: entryPrem,
      currentPremiumPerContract: currentPrem,
      totalPremiumCollected: totalPrem,
      // Broker position marks do not include an underlying spot or option Greeks.
      // Keep numeric fields neutral for legacy consumers but mark them unavailable
      // so dashboards and aggregations cannot present placeholders as live metrics.
      underlyingPriceAtEntry: 0,
      underlyingCurrentPrice: 0,
      strikeDistancePercent: 0,
      delta: 0,
      greeksAvailable: false,
      underlyingReferenceAvailable: false,
      gamma: 0,
      dailyTheta: 0,
      vega: 0,
      ivRankPercent: 0,
      unrealizedPnL: Number(pos.unrealized_pl.toFixed(2)),
      unrealizedPnLPercent: Number(pos.unrealized_plpc.toFixed(2)),
      profitTargetPercent: profitTakePercent,
      status: 'Open',
      tradingWarzPattern: 'BROKER_POSITION_UNVERIFIED_CONTEXT',
      goldenZoneSupportLevel: 0,
      setupGrade: 'NEUTRAL',
      whyOpenedThesis: `Live Alpaca Paper ${isShort ? 'Short' : 'Long'} ${parsed.formattedContract} (${contracts} contract${contracts === 1 ? '' : 's'}) filled @ ${entryPrem.toFixed(2)}. Live OPRA Greeks and underlying spot reference are unavailable in this position snapshot.`,
      executionSession: 'REGULAR',
    };
  });
}

export function alpacaOrdersToOptionsHistory(
  orders: AlpacaOrderDTO[],
  fills: AlpacaFillDTO[] = [],
  fillHistoryComplete = true
): OptionsTradeRecord[] {
  const optionOrders = orders.filter(
    (o) => o.asset_class === 'us_option' || parseOccOptionSymbol(o.symbol).isOption
  );
  const optionFills = fills.filter((fill) => parseOccOptionSymbol(fill.symbol).isOption);
  const lots = pairAlpacaOrdersFifo(optionOrders, optionFills, fillHistoryComplete)
    .filter((l) => l.closed && l.exitPrice !== undefined);

  return lots
    .map((lot) => {
      const parsed = parseOccOptionSymbol(lot.symbol);
      const isShort = lot.side === 'SHORT';
      const pnl = isShort
        ? (lot.entryPrice - (lot.exitPrice ?? lot.entryPrice)) * lot.qty * 100
        : ((lot.exitPrice ?? lot.entryPrice) - lot.entryPrice) * lot.qty * 100;
      const denom = Math.max(0.01, lot.entryPrice * lot.qty * 100);
      const pnlPct = Number(((pnl / denom) * 100).toFixed(1));
      // FILL activities describe executions, not OPEXP/OPASN settlement events.
      // Do not infer worthless expiration from a high realized return percentage.
      const outcomeReason: OptionsTradeRecord['outcomeReason'] =
        Math.abs(pnl) < 1 ? 'Break Even' : pnl > 0 ? 'Early Take-Profit' : 'Realized Loss';

      return {
        id: lot.id,
        date: (lot.exitTs || lot.entryTs).slice(0, 10),
        ticker: parsed.underlying,
        boughtSold: isShort ? ('Sold' as const) : ('Bought' as const),
        contract: lot.symbol,
        strike: parsed.strike,
        optionType: parsed.optionType,
        expiration: parsed.expirationLabel || parsed.expiration,
        expirationDateStr: parsed.expiration,
        profitDollars: Number(pnl.toFixed(2)),
        profitPercent: pnlPct,
        status: 'Closed' as const,
        outcomeReason,
        // Execution history contains premium fills, not historical OPRA Greeks
        // or underlying spot marks. Do not synthesize Delta/Theta from P&L.
        underlyingPriceAtEntry: 0,
        strikeDistancePercent: 0,
        delta: 0,
        thetaPerDay: 0,
        greeksAvailable: false,
        underlyingReferenceAvailable: false,
        tradingWarzPattern: 'BROKER_EXECUTION_HISTORY' as const,
        goldenZoneSupportLevel: 0,
        whyOpenedThesis: `Alpaca Paper closed ${parsed.formattedContract}: entry $${lot.entryPrice.toFixed(2)} -> exit $${lot.exitPrice?.toFixed(2)} (${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}).`,
        session: 'REGULAR' as const,
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
}

export function alpacaOrdersToOptionsSessionLogs(
  orders: AlpacaOrderDTO[],
  fills: AlpacaFillDTO[] = [],
  fillHistoryComplete = false,
  orderHistoryComplete = false,
): OptionsTradeLog[] {
  const optionOrders = orders.filter(
    order => order.asset_class === 'us_option' || parseOccOptionSymbol(order.symbol).isOption
  );

  // Without both complete broker histories, the starting lot inventory is not
  // provable. Keep realized order aggregates visible but do not guess OPEN/CLOSE.
  if (!fillHistoryComplete || !orderHistoryComplete) {
    return optionOrders
      .filter(order => order.filled_qty > 0)
      .map(order => {
        const price = order.filled_avg_price ?? order.limit_price ?? 0;
        return {
          id: `alpaca-opt-log-${order.id}`,
          timestamp: (order.filled_at || order.submitted_at).replace('T', ' ').slice(0, 16),
          positionId: order.id,
          contract: order.symbol,
          action: 'UNKNOWN' as const,
          contracts: order.filled_qty,
          premium: Number(price.toFixed(2)),
          reason: `Alpaca Paper fill classification unavailable: broker order/fill history is incomplete for ${order.symbol}.`,
        };
      })
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  const events = buildAlpacaExecutionEvents(orders, fills, true)
    .filter(event => event.assetClass === 'us_option' || parseOccOptionSymbol(event.symbol).isOption);
  const netContractsBySymbol = new Map<string, number>();
  const logs: OptionsTradeLog[] = [];

  const appendLog = (
    event: AlpacaExecutionEvent,
    action: OptionsTradeLog['action'],
    quantity: number,
    suffix: string,
  ) => {
    if (quantity <= 0) return;
    logs.push({
      id: `alpaca-opt-fill-${event.id}-${suffix}`,
      timestamp: event.timestamp.replace('T', ' ').slice(0, 16),
      positionId: event.orderId,
      contract: event.symbol,
      action,
      contracts: Number(quantity.toFixed(6)),
      premium: Number(event.price.toFixed(2)),
      reason: `Alpaca Paper ${action} ${quantity}x ${event.symbol} @ ${event.price.toFixed(2)} (fill ${event.id})`,
    });
  };

  // Reconstruct contract inventory in execution-time order. A fill that crosses
  // through zero is split into a closing leg and a new opening leg.
  for (const event of events) {
    const symbol = event.symbol.toUpperCase();
    let netContracts = netContractsBySymbol.get(symbol) || 0;
    let remaining = Math.abs(event.qty);
    if (event.side === 'buy') {
      if (netContracts < -0.00001) {
        const closingQty = Math.min(remaining, Math.abs(netContracts));
        appendLog(event, 'BUY_TO_CLOSE', closingQty, 'close-short');
        netContracts = Number((netContracts + closingQty).toFixed(6));
        remaining = Number((remaining - closingQty).toFixed(6));
      }
      if (remaining > 0.00001) {
        appendLog(event, 'BUY_TO_OPEN', remaining, 'open-long');
        netContracts = Number((netContracts + remaining).toFixed(6));
      }
    } else {
      if (netContracts > 0.00001) {
        const closingQty = Math.min(remaining, netContracts);
        appendLog(event, 'SELL_TO_CLOSE', closingQty, 'close-long');
        netContracts = Number((netContracts - closingQty).toFixed(6));
        remaining = Number((remaining - closingQty).toFixed(6));
      }
      if (remaining > 0.00001) {
        appendLog(event, 'SELL_TO_OPEN', remaining, 'open-short');
        netContracts = Number((netContracts - remaining).toFixed(6));
      }
    }
    netContractsBySymbol.set(symbol, netContracts);
  }
  return logs.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id));
}

export interface AlpacaEquityOrderCandidate {
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  type: 'market' | 'limit';
  time_in_force: 'day';
  client_order_id: string;
  sector: string;
  setupType: string;
  qualityScore: number;
  stopLoss: number;
  targetPrice: number;
  signalTimestamp?: number;
  signalDate?: string;
  signalPrice?: number;
  atr14?: number;
  rationale: string;
  initialRiskDollars?: number;
  regimeMultiplier?: number;
  entryMarketContext?: EntryMarketContext | null;
}

export interface AlpacaRiskGateSkip {
  symbol: string;
  sector: string;
  reasons: string[];
  setupType?: string;
  signalPrice?: number;
  signalTimestamp?: number;
  signalDate?: string;
  stopLoss?: number;
  atr14?: number;
}

export function resolveEquitySector(symbol: string, explicitSector?: string): string {
  if (explicitSector && explicitSector.trim() && explicitSector !== 'US Equities' && explicitSector !== 'Equities') {
    return explicitSector.trim();
  }
  const sym = symbol.trim().toUpperCase();
  const sp = SP500_UNIVERSE.find((c) => c.symbol.toUpperCase() === sym);
  if (sp?.sector) return sp.sector;
  const global = lookupGlobalCompany(sym);
  if (global?.sector) return global.sector;
  return explicitSector?.trim() || 'US Equities';
}

export function buildIdempotentClientOrderId(params: {
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  asOfIso?: string;
  prefix?: string;
}): string {
  const datePart = (params.asOfIso || new Date().toISOString()).slice(0, 10).replace(/-/g, '');
  const cleanSym = params.symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 18);
  const tag = params.prefix || 'trullas';
  return `${tag}_${cleanSym}_${params.side}_${params.qty}_${datePart}`.slice(0, 48);
}

export function selectAlpacaEquityCandidates(
  overview: AlpacaOverviewDTO,
  marketItems: Array<{
    symbol: string;
    sector?: string;
    currentPrice: number;
    atr?: number;
    atrPercent?: number;
    evaluatedBarTimestamp?: number;
    evaluatedBarDate?: string;
    dataQuality?: DataQuality;
    fetchedAtMs?: number;
    stale?: boolean;
    structuralContext?: MarketStructuralSummary | null;
    setups?: any[];
  }>,
  settings: MasterPlanSettings,
  maxOpenPositions: number,
  options?: {
    nowMs?: number;
    maxQuoteAgeMs?: number;
    marketHealth?: MarketHealthReport | null;
    queuedCandidates?: BotQueuedCandidate[];
    activeMemory?: ActiveMemoryState | null;
  }
): {
  ordersToPlace: AlpacaEquityOrderCandidate[];
  positionsToClose: Array<{ symbol: string; percentage: number; reason: string; isReversal?: boolean }>;
  reversalRequests: ReversalCloseRequest[];
  skippedByRiskGates: AlpacaRiskGateSkip[];
  marketHealthBlocked?: boolean;
  marketHealthSummary?: string;
} {
  const ordersToPlace: AlpacaEquityOrderCandidate[] = [];
  const positionsToClose: Array<{ symbol: string; percentage: number; reason: string; isReversal?: boolean }> = [];
  const reversalRequests: ReversalCloseRequest[] = [];
  const skippedByRiskGates: AlpacaRiskGateSkip[] = [];

  if (!overview.configured || !overview.account) {
    return { ordersToPlace, positionsToClose, reversalRequests, skippedByRiskGates };
  }

  const effectiveMarketItems =
    options?.queuedCandidates && options.queuedCandidates.length > 0
      ? mergeQueuedCandidatesWithMarketItems(options.queuedCandidates, marketItems)
      : marketItems;

  const activeQueuedBySymbol = new Map<string, BotQueuedCandidate>();
  for (const qc of options?.queuedCandidates || []) {
    if (qc.status === 'QUEUED') {
      activeQueuedBySymbol.set(qc.symbol.toUpperCase(), qc);
    }
  }

  // Evaluate open Alpaca equity positions against ATR stop / T2 target exits + queued opposite reversals
  const heldPositions = alpacaPositionsToAutomatedPositions(
    overview.equityPositions, overview.orders, effectiveMarketItems, new Date(options?.nowMs ?? Date.now()),
  );
  for (const pos of heldPositions) {
    const isBull = pos.direction === 'BULLISH';
    const hitStop = isBull ? pos.currentPrice <= pos.stopLoss : pos.currentPrice >= pos.stopLoss;
    const hitT2 = isBull ? pos.currentPrice >= pos.target2 : pos.currentPrice <= pos.target2;
    const queuedOpposite = activeQueuedBySymbol.get(pos.symbol.toUpperCase());
    const isOppositeReversal =
      queuedOpposite &&
      ((isBull && queuedOpposite.direction === 'BEARISH') ||
        (!isBull && queuedOpposite.direction === 'BULLISH'));

    if (hitStop) {
      positionsToClose.push({ symbol: pos.symbol, percentage: 100, reason: `ATR stop-loss triggered at $${pos.currentPrice.toFixed(2)}` });
    } else if (hitT2) {
      positionsToClose.push({ symbol: pos.symbol, percentage: 100, reason: `Target 2 reached at $${pos.currentPrice.toFixed(2)}` });
    } else if (isOppositeReversal && queuedOpposite) {
      const reason = `Reversal exit (${queuedOpposite.source} queued ${queuedOpposite.direction} ${queuedOpposite.setupType})`;
      positionsToClose.push({ symbol: pos.symbol, percentage: 100, reason, isReversal: true });
      reversalRequests.push({
        symbol: pos.symbol,
        targetDirection: queuedOpposite.direction,
        reason,
      });
    }
  }

  const openSymbols = new Set(overview.equityPositions.map((p) => p.symbol.toUpperCase()));
  const pendingSymbols = new Set(
    overview.orders
      .filter((o) => ['new', 'accepted', 'pending_new', 'partially_filled'].includes(o.status))
      .map((o) => o.symbol.toUpperCase())
  );
  const existingClientOrderIds = new Set(
    overview.orders
      .map((o) => o.client_order_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  );

  let remainingSlots = Math.max(0, maxOpenPositions - overview.equityPositions.length);
  let remainingBuyingPower = overview.account.buying_power;

  const accountEquity = overview.account.equity > 0 ? overview.account.equity : settings.simCapitalUsd;
  const effectiveSettings: MasterPlanSettings = {
    ...settings,
    simCapitalUsd: accountEquity,
    dataQuality: 'live',
  };

  // Track real sector notional exposure across held positions + newly queued buys
  const sectorMapFromItems = new Map<string, string>();
  for (const item of marketItems) {
    sectorMapFromItems.set(item.symbol.toUpperCase(), resolveEquitySector(item.symbol, item.sector));
  }
  const sectorExposureDollars = new Map<string, number>();
  for (const pos of overview.equityPositions) {
    const sec = resolveEquitySector(pos.symbol, sectorMapFromItems.get(pos.symbol.toUpperCase()));
    const mv = Math.abs(pos.market_value || pos.qty * pos.current_price || 0);
    sectorExposureDollars.set(sec, (sectorExposureDollars.get(sec) || 0) + mv);
  }

  // Real daily loss % from Alpaca account day P&L
  const dailyLossPct =
    overview.account.day_pnl_pct < 0 ? Math.abs(overview.account.day_pnl_pct) : 0;

  const nowMs = options?.nowMs ?? Date.now();
  const maxQuoteAgeMs = options?.maxQuoteAgeMs ?? 45 * 60 * 1000;
  const asOfIso = new Date(nowMs).toISOString();

  const marketHealth = options?.marketHealth ?? null;
  const resolvedRegimeScore = marketHealth ? marketHealth.current.score : 70;
  const marketCrashBlocked =
    marketHealth !== null &&
    (marketHealth.current.safetyStatus === 'CRASH_DEFENSE' || !marketHealth.current.allowNewEntries);
  const marketHealthSummary = marketHealth
    ? `Health ${marketHealth.current.score}/100 (${marketHealth.current.label}), VIX ${
        marketHealth.current.vix !== null ? marketHealth.current.vix.toFixed(1) : 'N/A'
      }, 1M Net Vol ${
        marketHealth.current.netVolume1MBillions < 0
          ? `-$${Math.abs(marketHealth.current.netVolume1MBillions).toFixed(1)}B`
          : `+$${marketHealth.current.netVolume1MBillions.toFixed(1)}B`
      }`
    : undefined;

  for (const item of effectiveMarketItems) {
    if (remainingSlots <= 0 || remainingBuyingPower < 100) break;
    const sym = item.symbol.toUpperCase();
    if (sym.includes('=F') || sym.includes('-USD') || sym.includes('=X')) continue;

    const sector = resolveEquitySector(sym, item.sector);
    if (openSymbols.has(sym) || pendingSymbols.has(sym)) {
      if (activeQueuedBySymbol.has(sym)) {
        skippedByRiskGates.push({
          symbol: sym,
          sector,
          reasons: [
            openSymbols.has(sym)
              ? `Position already open in ${sym} (duplicate entry blocked)`
              : `Working order already pending in ${sym}`,
          ],
        });
      }
      continue;
    }

    const mainSetup = item.setups?.[0];
    if (!mainSetup || !item.currentPrice || item.currentPrice <= 0) continue;
    const isBull = String(mainSetup.type || '').includes('BULLISH');
    if (!isBull) {
      if (activeQueuedBySymbol.has(sym)) {
        skippedByRiskGates.push({
          symbol: sym,
          sector,
          reasons: ['Long-only equity gate: BEARISH queued signals only exit existing longs (no naked shorts)'],
        });
      }
      continue;
    }

    // Capture the exact closed daily bar and deterministic risk levels before
    // any subsequent gate can reject this otherwise-valid long candidate.
    const isStale =
      Boolean(item.stale) ||
      item.dataQuality === 'estimated' ||
      (typeof item.fetchedAtMs === 'number' &&
        Number.isFinite(item.fetchedAtMs) &&
        nowMs - item.fetchedAtMs > maxQuoteAgeMs);
    const itemDataQuality: DataQuality = isStale ? 'cached' : item.dataQuality || 'live';
    const atr = item.atr && item.atr > 0 ? item.atr : item.currentPrice * 0.02;
    const levels = calculateLevels({
      symbol: sym,
      direction: 'long',
      currentPrice: item.currentPrice,
      atr14: atr,
      recentBars: [{ o: item.currentPrice, h: item.currentPrice + atr * 0.6, l: item.currentPrice - atr * 0.6, c: item.currentPrice }],
      dataQuality: itemDataQuality,
      asOf: asOfIso,
    });
    const outcomeFields: {
      signalTimestamp?: number;
      signalDate?: string;
      signalPrice?: number;
      stopLoss?: number;
      atr14?: number;
    } = Number.isFinite(Number(item.evaluatedBarTimestamp)) &&
      typeof item.evaluatedBarDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.evaluatedBarDate)
      ? {
          signalTimestamp: Number(item.evaluatedBarTimestamp),
          signalDate: item.evaluatedBarDate,
          signalPrice: item.currentPrice,
          stopLoss: levels.stop.price,
          atr14: atr,
        }
      : {};

    if (marketCrashBlocked && marketHealth) {
      skippedByRiskGates.push({
        symbol: sym,
        sector,
        setupType: String(mainSetup.type || 'BULLISH_TRIPLE'),
        ...outcomeFields,
        signalPrice: item.currentPrice,
        reasons: [
          `Market Health Crash Defense: ${marketHealthSummary} (${marketHealth.current.reasons.join('; ')})`,
        ],
      });
      continue;
    }

    const candStructural =
      item.structuralContext ??
      (sym === 'SPY'
        ? marketHealth?.structuralContext?.spy ?? null
        : sym === 'QQQ'
          ? marketHealth?.structuralContext?.qqq ?? null
          : null);
    const broadIndexInGap =
      marketHealth?.structuralContext?.spy?.regime === 'IN_VOLUME_GAP' &&
      marketHealth?.structuralContext?.qqq?.regime === 'IN_VOLUME_GAP';

    if (
      candStructural?.regime === 'IN_VOLUME_GAP' ||
      (broadIndexInGap && candStructural?.regime !== 'AT_INSTITUTIONAL_BUY_ZONE')
    ) {
      const gapDesc = candStructural?.activeVolumeGap
        ? `$${candStructural.activeVolumeGap.low.toFixed(2)}–$${candStructural.activeVolumeGap.high.toFixed(2)} LVN air pocket`
        : 'SPY/QQQ LVN Volume Gap vacuum';
      skippedByRiskGates.push({
        symbol: sym,
        sector,
        setupType: String(mainSetup.type || 'BULLISH_TRIPLE'),
        ...outcomeFields,
        signalPrice: item.currentPrice,
        reasons: [
          `Volume Gap Guard: ${sym} blocked inside ${gapDesc} (awaiting HVN / Institutional Buy Zone floor)`,
        ],
      });
      continue;
    }

    const setupName = String(mainSetup.type || 'BULLISH_TRIPLE');
    const setupQualityScore = Number(mainSetup.qualityScore || 75);
    const memoryEval = options?.activeMemory
      ? queryMemoryForSetup(options.activeMemory, sym, setupName, setupQualityScore, marketHealth, {
          assetMode: 'EQUITY',
          symbolStructural: candStructural,
        })
      : null;

    if (memoryEval && !memoryEval.isApproved) {
      skippedByRiskGates.push({
        symbol: sym,
        sector,
        setupType: setupName,
        ...outcomeFields,
        signalPrice: item.currentPrice,
        reasons: [memoryEval.auditRationale],
      });
      continue;
    }

    const currentSectorDollars = sectorExposureDollars.get(sector) || 0;
    const currentSectorExposurePct =
      accountEquity > 0 ? Number(((currentSectorDollars / accountEquity) * 100).toFixed(2)) : 0;

    const gate = canTrade({
      symbol: sym,
      direction: 'long',
      sector,
      setupScore: setupQualityScore,
      levels,
      currentPrice: item.currentPrice,
      marketOpenOverride: true, // Manual cycle click evaluates live setups cleanly; scheduler enforces NYSE hours
      dailyLossPct,
      currentSectorExposurePct,
      regimeScore: resolvedRegimeScore,
      customSettings: {
        ...effectiveSettings,
        dataQuality: itemDataQuality,
      },
    });

    if (!gate.allow || gate.suggestedQty < 1) {
      if (gate.fails.length > 0) {
        skippedByRiskGates.push({
          symbol: sym,
          sector,
          setupType: setupName,
          ...outcomeFields,
          signalPrice: item.currentPrice,
          reasons: gate.fails.map((f) => `${f.name}: ${f.detail}`),
        });
      }
      continue;
    }

    const adaptiveMult = memoryEval ? memoryEval.sizingMultiplier : 1.0;
    const marketSafetyMult =
      marketHealth &&
      marketHealth.current.sizeMultiplier > 0 &&
      marketHealth.current.sizeMultiplier < 1.0
        ? marketHealth.current.sizeMultiplier
        : 1.0;
    const effectiveMult = Number((adaptiveMult * marketSafetyMult).toFixed(4));
    const adaptedSuggestedQty =
      effectiveMult !== 1.0
        ? Math.max(1, Math.round(gate.suggestedQty * effectiveMult))
        : gate.suggestedQty;

    const maxAffordable = Math.floor(remainingBuyingPower / item.currentPrice);
    // Also keep single incremental addition from breaching sector dollar cap if cap > 0
    const maxSectorDollars = (accountEquity * effectiveSettings.maxSectorExposurePct) / 100;
    const remainingSectorDollars = Math.max(0, maxSectorDollars - currentSectorDollars);
    const maxQtyBySector =
      effectiveSettings.maxSectorExposurePct > 0
        ? Math.floor(remainingSectorDollars / item.currentPrice)
        : adaptedSuggestedQty;

    const qty = Math.min(adaptedSuggestedQty, maxAffordable, maxQtyBySector);
    if (qty < 1) {
      skippedByRiskGates.push({
        symbol: sym,
        sector,
        setupType: setupName,
        ...outcomeFields,
        signalPrice: item.currentPrice,
        reasons: [
          maxQtyBySector < 1
            ? `Sector Exposure Within Cap: adding 1 sh of ${sym} would breach ${effectiveSettings.maxSectorExposurePct.toFixed(0)}% ${sector} cap`
            : `Insufficient Alpaca buying power for ${sym}`,
        ],
      });
      continue;
    }

    const clientOrderId = buildIdempotentClientOrderId({
      symbol: sym,
      side: 'buy',
      qty,
      asOfIso,
    });
    if (existingClientOrderIds.has(clientOrderId)) {
      skippedByRiskGates.push({
        symbol: sym,
        sector,
        setupType: setupName,
        ...outcomeFields,
        signalPrice: item.currentPrice,
        reasons: [`Duplicate order suppressed by idempotency key (${clientOrderId})`],
      });
      continue;
    }

    const notional = qty * item.currentPrice;
    remainingBuyingPower -= notional;
    remainingSlots -= 1;
    openSymbols.add(sym);
    existingClientOrderIds.add(clientOrderId);
    sectorExposureDollars.set(sector, currentSectorDollars + notional);

    const stopPrice = levels.stop.price;
    const initialRiskDollars =
      item.currentPrice > stopPrice
        ? Number(((item.currentPrice - stopPrice) * qty).toFixed(2))
        : Number((atr * 1.25 * qty).toFixed(2));
    const entryMarketContext = buildEntryMarketContextFromReport(marketHealth, {
      entryDate: asOfIso.slice(0, 10),
      symbolStructural: candStructural,
      initialRiskDollars,
      assetMode: 'EQUITY',
      source: 'LIVE_ORDER',
    });

    const structuralTag = candStructural
      ? candStructural.regime === 'AT_INSTITUTIONAL_BUY_ZONE' && candStructural.institutionalBuyZone
        ? ` • Inst. Buy Zone $${candStructural.institutionalBuyZone.low.toFixed(2)}–$${candStructural.institutionalBuyZone.high.toFixed(2)}${candStructural.isChurnAbsorption ? ' (Churn Absorption)' : ''}`
        : ` • Vol Sent ${candStructural.mtfVolumeSentiment >= 0 ? '+' : ''}${candStructural.mtfVolumeSentiment}/10`
      : '';
    const memTag = memoryEval
      ? ` • Memory ${memoryEval.sizingMultiplier.toFixed(2)}x`
      : '';
    const safetyMultTag =
      marketSafetyMult < 1.0
        ? ` • Safety ${marketSafetyMult.toFixed(2)}x`
        : '';

    ordersToPlace.push({
      symbol: sym,
      side: 'buy',
      qty,
      type: 'market',
      time_in_force: 'day',
      client_order_id: clientOrderId,
      sector,
      setupType: setupName,
      qualityScore: Number(mainSetup.qualityScore || 80),
      stopLoss: stopPrice,
      targetPrice: levels.targets[1]?.price || levels.targets[0]?.price || Number((item.currentPrice * 1.05).toFixed(2)),
      ...outcomeFields,
      initialRiskDollars,
      regimeMultiplier: effectiveMult,
      entryMarketContext,
      rationale: `${mainSetup.type} (Score ${mainSetup.qualityScore}) • Risk-sized ${qty} sh @ ~$${item.currentPrice.toFixed(2)} [${sector}]${structuralTag}${memTag}${safetyMultTag}${
        marketHealthSummary ? ` • ${marketHealthSummary}` : ''
      }`,
    });
  }

  return {
    ordersToPlace,
    positionsToClose,
    reversalRequests,
    skippedByRiskGates,
    marketHealthBlocked: marketCrashBlocked,
    marketHealthSummary,
  };
}
