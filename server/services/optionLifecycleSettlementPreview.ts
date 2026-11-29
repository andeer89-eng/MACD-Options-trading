import type { OptionLifecycleReconciliationGroup } from './optionLifecycleReconciliation.ts';

export interface OptionSettlementPreviewOrder {
  id: string;
  symbol: string;
  asset_class?: string;
  side: 'buy' | 'sell' | string;
  filled_qty: number;
  filled_avg_price: number | null;
  filled_at: string | null;
  submitted_at: string;
}

export interface OptionSettlementPreviewFill {
  id: string;
  order_id: string;
  symbol: string;
  qty: number;
  price: number;
  transaction_time: string;
}

export type OptionSettlementPreviewStatus =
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

export interface OptionSettlementLotAllocation {
  openingOrderId: string;
  contracts: number;
  openingPremiumPerShare: number;
  premiumAmount: number;
  pricingSource: 'FILL_ACTIVITIES' | 'ORDER_FILLED_AVG_PRICE';
}

export interface OptionLifecycleSettlementPreviewItem {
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
  allocations: OptionSettlementLotAllocation[];
  pricingSources: Array<'FILL_ACTIVITIES' | 'ORDER_FILLED_AVG_PRICE'>;
  status: OptionSettlementPreviewStatus;
  reasons: string[];
  feesIncluded: false;
  accountingApplied: false;
}

interface Execution {
  at: number;
  date: string;
  orderId: string;
  fillId: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  price: number;
  pricingSource: OptionSettlementLotAllocation['pricingSource'];
}

interface OpenOptionLot {
  openingOrderId: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  premiumPerShare: number;
  pricingSource: OptionSettlementLotAllocation['pricingSource'];
}

export interface OptionSettlementPreviewPosition {
  symbol: string;
  qty: number;
  asset_class?: string;
}

interface PreviewGroupEvent {
  at: number;
  group: OptionLifecycleReconciliationGroup;
  optionEvent: OptionLifecycleReconciliationGroup['optionEvents'][number];
  optionSymbol: string;
  date: string;
  contracts: number;
  settlementKind: 'UNDERLYING_DELIVERY' | 'CASH_SETTLEMENT' | 'WORTHLESS_EXPIRY';
  cashSettlement: OptionLifecycleReconciliationGroup['cashSettlements'][number] | null;
}

const OPTION_SYMBOL = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
const INDEX_OPTION_ROOTS = new Set(['SPX', 'SPXW', 'SPXO', 'XSP', 'VIX', 'VIXW', 'DJX', 'DJXW']);
const STANDARD_OPTION_MULTIPLIER = 100;
const QTY_TOLERANCE = 0.00001;

function dateKey(value: string): string {
  return String(value || '').slice(0, 10);
}

function utcDayStart(value: string): number | null {
  const key = dateKey(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const parsed = Date.parse(key + 'T00:00:00.000Z');
  if (!Number.isFinite(parsed)) return null;
  // Date.parse may normalize impossible dates (for example, February 30).
  // Lifecycle ordering must never silently move an event to another day.
  return new Date(parsed).toISOString().slice(0, 10) === key ? parsed : null;
}

function utcDate(value: string): string | null {
  const rawDate = String(value || '').slice(0, 10);
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(rawDate) || utcDayStart(rawDate) === null) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : null;
}

function closeEnough(a: number, b: number): boolean {
  return Math.abs(a - b) <= QTY_TOLERANCE;
}

function hasSameDayUnderlyingExecution(
  symbol: string,
  date: string,
  orders: OptionSettlementPreviewOrder[],
  fills: OptionSettlementPreviewFill[],
): boolean {
  const normalizedSymbol = symbol.trim().toUpperCase();
  const normalizedDate = dateKey(date);
  if (!normalizedSymbol || !normalizedDate) return true;

  if ((fills || []).some(fill =>
    String(fill?.symbol || '').trim().toUpperCase() === normalizedSymbol &&
    utcDate(String(fill?.transaction_time || '')) === normalizedDate &&
    Number(fill?.qty) > QTY_TOLERANCE
  )) return true;

  return (orders || []).some(order => {
    if (String(order?.symbol || '').trim().toUpperCase() !== normalizedSymbol ||
        Number(order?.filled_qty) <= QTY_TOLERANCE) return false;
    const filledAt = String(order?.filled_at || '');
    const submittedAt = String(order?.submitted_at || '');
    const timestamp = filledAt || submittedAt;
    return utcDate(timestamp) === normalizedDate;
  });
}

function buildOptionExecutions(
  orders: OptionSettlementPreviewOrder[],
  fills: OptionSettlementPreviewFill[],
): { executions: Execution[]; invalidPriceSymbols: Set<string> } {
  const fillsByOrder = new Map<string, OptionSettlementPreviewFill[]>();
  const seenFillIds = new Set<string>();
  for (const fill of fills || []) {
    const id = String(fill?.id || '').trim();
    const orderId = String(fill?.order_id || '').trim();
    if (!id || !orderId || seenFillIds.has(id)) continue;
    seenFillIds.add(id);
    const rows = fillsByOrder.get(orderId) || [];
    rows.push(fill);
    fillsByOrder.set(orderId, rows);
  }

  const executions: Execution[] = [];
  const invalidPriceSymbols = new Set<string>();
  for (const order of orders || []) {
    const symbol = String(order?.symbol || '').trim().toUpperCase();
    if (!OPTION_SYMBOL.test(symbol)) continue;
    const qty = Number(order.filled_qty);
    if (!Number.isFinite(qty) || qty <= QTY_TOLERANCE) continue;
    const orderId = String(order.id || '').trim();
    const orderSide = String(order.side || '').toLowerCase();
    if (!orderId || (orderSide !== 'buy' && orderSide !== 'sell')) {
      invalidPriceSymbols.add(symbol);
      continue;
    }
    const side: Execution['side'] = orderSide === 'buy' ? 'LONG' : 'SHORT';
    const orderFills = (fillsByOrder.get(orderId) || [])
      .filter(fill => String(fill.symbol || '').trim().toUpperCase() === symbol)
      .map(fill => ({
        id: String(fill.id || ''),
        qty: Number(fill.qty),
        price: Number(fill.price),
        at: Date.parse(fill.transaction_time),
      }))
      .filter(fill => fill.id && Number.isFinite(fill.qty) && fill.qty > 0 &&
        Number.isFinite(fill.price) && fill.price > 0 && Number.isFinite(fill.at));

    const filledQtyFromActivities = orderFills.reduce((sum, fill) => sum + fill.qty, 0);
    if (orderFills.length > 0 && closeEnough(filledQtyFromActivities, qty)) {
      for (const fill of orderFills) {
        executions.push({
          at: fill.at,
          date: new Date(fill.at).toISOString().slice(0, 10),
          orderId,
          fillId: fill.id,
          symbol,
          side,
          qty: fill.qty,
          price: fill.price,
          pricingSource: 'FILL_ACTIVITIES',
        });
      }
      continue;
    }

    const averagePrice = order.filled_avg_price === null ? NaN : Number(order.filled_avg_price);
    const fallbackTimestamp = String(order.filled_at || '');
    const fallbackAt = Date.parse(fallbackTimestamp);
    if (Number.isFinite(averagePrice) && averagePrice > 0 && Number.isFinite(fallbackAt)) {
      executions.push({
        at: fallbackAt,
        date: new Date(fallbackAt).toISOString().slice(0, 10),
        orderId,
        fillId: '',
        symbol,
        side,
        qty,
        price: averagePrice,
        pricingSource: 'ORDER_FILLED_AVG_PRICE',
      });
    } else {
      invalidPriceSymbols.add(symbol);
    }
  }

  executions.sort((a, b) => a.at - b.at ||
    a.orderId.localeCompare(b.orderId) || a.fillId.localeCompare(b.fillId));
  return { executions, invalidPriceSymbols };
}

function applyExecution(
  inventory: Map<string, OpenOptionLot[]>,
  execution: Execution,
): void {
  const queue = inventory.get(execution.symbol) || [];
  let remaining = execution.qty;
  while (remaining > QTY_TOLERANCE && queue.length > 0 && queue[0].side !== execution.side) {
    const lot = queue[0];
    const closed = Math.min(remaining, lot.qty);
    lot.qty -= closed;
    remaining -= closed;
    if (lot.qty <= QTY_TOLERANCE) queue.shift();
  }
  if (remaining > QTY_TOLERANCE) {
    queue.push({
      openingOrderId: execution.orderId,
      side: execution.side,
      qty: remaining,
      premiumPerShare: execution.price,
      pricingSource: execution.pricingSource,
    });
  }
  inventory.set(execution.symbol, queue);
}

function allocateFifoLots(
  inventory: Map<string, OpenOptionLot[]>,
  symbol: string,
  side: 'LONG' | 'SHORT',
  contracts: number,
): { allocations: OptionSettlementLotAllocation[]; missingContracts: number } {
  const queue = inventory.get(symbol) || [];
  let remaining = contracts;
  const allocations: OptionSettlementLotAllocation[] = [];
  for (const lot of queue) {
    if (remaining <= QTY_TOLERANCE) break;
    if (lot.side !== side) continue;
    const allocated = Math.min(remaining, lot.qty);
    if (allocated <= QTY_TOLERANCE) continue;
    allocations.push({
      openingOrderId: lot.openingOrderId,
      contracts: allocated,
      openingPremiumPerShare: lot.premiumPerShare,
      premiumAmount: allocated * lot.premiumPerShare * 100,
      pricingSource: lot.pricingSource,
    });
    lot.qty -= allocated;
    remaining -= allocated;
  }
  const compacted = queue.filter(lot => lot.qty > QTY_TOLERANCE);
  inventory.set(symbol, compacted);
  return { allocations, missingContracts: Math.max(0, remaining) };
}

export interface OptionSettlementPreviewPosition {
  symbol: string;
  qty: number;
  asset_class?: string;
}

function parseOptionRoot(symbol: string): string | null {
  const match = symbol.trim().toUpperCase().match(/^([A-Z]{1,6})\d{6}[CP]\d{8}$/);
  return match?.[1] || null;
}

function calculateOptionRealizedPnl(
  allocations: OptionSettlementLotAllocation[],
  side: 'LONG' | 'SHORT',
  exitPrice: number,
): number {
  return allocations.reduce((sum, allocation) => {
    const perSharePnl = side === 'LONG'
      ? exitPrice - allocation.openingPremiumPerShare
      : allocation.openingPremiumPerShare - exitPrice;
    return sum + perSharePnl * allocation.contracts * STANDARD_OPTION_MULTIPLIER;
  }, 0);
}

/**
 * Builds read-only previews for standard equity-option delivery, index-option
 * cash settlement and worthless expiry. All source histories must be complete.
 * OPEXP is not posted locally until Paper has published the NTA on a later day
 * and the broker snapshot confirms that the option position is gone.
 */
export function buildOptionLifecycleSettlementPreview(input: {
  groups: OptionLifecycleReconciliationGroup[];
  orders: OptionSettlementPreviewOrder[];
  fills: OptionSettlementPreviewFill[];
  lifecycleHistoryComplete: boolean;
  orderHistoryComplete: boolean;
  fillHistoryComplete: boolean;
  brokerPositions?: OptionSettlementPreviewPosition[];
  asOf?: string;
}): OptionLifecycleSettlementPreviewItem[] {
  const { executions, invalidPriceSymbols } = buildOptionExecutions(input.orders || [], input.fills || []);
  const asOfDate = input.asOf ? utcDate(input.asOf) : null;
  const lifecycleEvents: PreviewGroupEvent[] = [];

  for (const group of input.groups || []) {
    const optionRows = group.optionEvents.filter(event =>
      event.activityType === 'OPASN' ||
      event.activityType === 'OPEXC' ||
      event.activityType === 'OPEXP'
    );
    for (const optionEvent of optionRows) {
      const date = dateKey(optionEvent.date);
      const at = utcDayStart(date);
      const cashSettlement = group.cashSettlements.length === 1
        ? group.cashSettlements[0]
        : null;

      let settlementKind: PreviewGroupEvent['settlementKind'] = 'UNDERLYING_DELIVERY';
      if (optionEvent.activityType === 'OPEXP') {
        settlementKind = 'WORTHLESS_EXPIRY';
      } else if (group.cashSettlements.length > 0 && group.underlyingTrades.length === 0) {
        settlementKind = 'CASH_SETTLEMENT';
      }

      lifecycleEvents.push({
        at: at ?? Number.NaN,
        group,
        optionEvent,
        optionSymbol: optionEvent.symbol.toUpperCase(),
        date,
        contracts: Math.abs(optionEvent.qty),
        settlementKind,
        cashSettlement,
      });
    }
  }

  lifecycleEvents.sort((a, b) => a.at - b.at ||
    a.optionSymbol.localeCompare(b.optionSymbol) ||
    a.group.activityId.localeCompare(b.group.activityId));

  const sameDayOrderCount = new Map<string, number>();
  for (const execution of executions) {
    const key = execution.symbol + '|' + execution.date;
    sameDayOrderCount.set(key, (sameDayOrderCount.get(key) || 0) + 1);
  }
  const sameDayLifecycleCount = new Map<string, number>();
  for (const item of lifecycleEvents) {
    const key = item.optionSymbol + '|' + item.date;
    sameDayLifecycleCount.set(key, (sameDayLifecycleCount.get(key) || 0) + 1);
  }

  const sameDayUnderlyingLifecycleCount = new Map<string, number>();
  for (const item of lifecycleEvents.filter(row => row.settlementKind === 'UNDERLYING_DELIVERY')) {
    const underlying = item.group.settlementEvidence.optionType
      ? parseOptionRoot(item.optionSymbol) || ''
      : '';
    const key = underlying + '|' + item.date;
    sameDayUnderlyingLifecycleCount.set(key, (sameDayUnderlyingLifecycleCount.get(key) || 0) + 1);
  }

  const timeline = [
    ...executions.map(execution => ({ type: 'EXECUTION' as const, at: execution.at, execution })),
    ...lifecycleEvents.map(lifecycle => ({ type: 'LIFECYCLE' as const, at: lifecycle.at, lifecycle })),
  ].sort((a, b) => {
    const byTime = a.at - b.at;
    if (byTime !== 0) return byTime;
    if (a.type !== b.type) return a.type === 'EXECUTION' ? -1 : 1;
    if (a.type === 'EXECUTION' && b.type === 'EXECUTION') {
      return a.execution.orderId.localeCompare(b.execution.orderId) ||
        a.execution.fillId.localeCompare(b.execution.fillId);
    }
    if (a.type === 'LIFECYCLE' && b.type === 'LIFECYCLE') {
      return a.lifecycle.optionSymbol.localeCompare(b.lifecycle.optionSymbol) ||
        a.lifecycle.group.activityId.localeCompare(b.lifecycle.group.activityId);
    }
    return 0;
  });

  const inventory = new Map<string, OpenOptionLot[]>();
  const blockedContracts = new Set<string>();
  const results: OptionLifecycleSettlementPreviewItem[] = [];

  for (const item of timeline) {
    if (item.type === 'EXECUTION') {
      applyExecution(inventory, item.execution);
      continue;
    }

    const lifecycle = item.lifecycle;
    const event = lifecycle.optionEvent;
    const group = lifecycle.group;
    const parsedRoot = parseOptionRoot(lifecycle.optionSymbol);
    const queue = inventory.get(lifecycle.optionSymbol) || [];
    const liveOptionPositions = (input.brokerPositions || []).filter(position =>
      String(position.symbol || '').trim().toUpperCase() === lifecycle.optionSymbol &&
      Math.abs(Number(position.qty)) > QTY_TOLERANCE
    );
    const sameDayOrderAmbiguous =
      (sameDayOrderCount.get(lifecycle.optionSymbol + '|' + lifecycle.date) || 0) > 0;
    const sameDayLifecycleAmbiguous =
      (sameDayLifecycleCount.get(lifecycle.optionSymbol + '|' + lifecycle.date) || 0) > 1;
    const earlierLifecycleBlocked = blockedContracts.has(lifecycle.optionSymbol);

    let optionPositionSide: 'LONG' | 'SHORT' | null = null;
    if (event.activityType === 'OPASN') optionPositionSide = 'SHORT';
    if (event.activityType === 'OPEXC') optionPositionSide = 'LONG';
    if (event.activityType === 'OPEXP') {
      const openSides = [...new Set(queue.filter(lot => lot.qty > QTY_TOLERANCE).map(lot => lot.side))];
      if (openSides.length === 1) optionPositionSide = openSides[0];
    }

    const reasons: string[] = [];
    let status: OptionSettlementPreviewStatus = 'PREVIEW_READY';
    let allocations: OptionSettlementLotAllocation[] = [];
    let cashSettlement: OptionLifecycleReconciliationGroup['cashSettlements'][number] | null = null;

    if (!Number.isFinite(lifecycle.at) || !parsedRoot || !OPTION_SYMBOL.test(lifecycle.optionSymbol) ||
        !Number.isFinite(lifecycle.contracts) || lifecycle.contracts <= QTY_TOLERANCE) {
      status = 'CONTRACT_HISTORY_AMBIGUOUS';
      reasons.push('LIFECYCLE_EVENT_DATE_SYMBOL_OR_QUANTITY_INVALID');
    } else if (!input.lifecycleHistoryComplete || !input.orderHistoryComplete || !input.fillHistoryComplete) {
      status = 'HISTORY_INCOMPLETE';
      if (!input.lifecycleHistoryComplete) reasons.push('LIFECYCLE_HISTORY_INCOMPLETE');
      if (!input.orderHistoryComplete) reasons.push('ORDER_HISTORY_INCOMPLETE');
      if (!input.fillHistoryComplete) reasons.push('FILL_HISTORY_INCOMPLETE');
    } else if (sameDayOrderAmbiguous) {
      status = 'SAME_DAY_ORDER_TIME_AMBIGUOUS';
      reasons.push('OPTION_ORDER_AND_LIFECYCLE_EVENT_SHARE_DATE_WITHOUT_EXECUTION_ORDER');
    } else if (sameDayLifecycleAmbiguous) {
      status = 'SAME_DAY_LIFECYCLE_TIME_AMBIGUOUS';
      reasons.push('MULTIPLE_LIFECYCLE_EVENTS_FOR_CONTRACT_ON_SAME_DATE');
    } else if (earlierLifecycleBlocked) {
      status = 'CONTRACT_HISTORY_AMBIGUOUS';
      reasons.push('EARLIER_LIFECYCLE_EVENT_FOR_CONTRACT_COULD_NOT_BE_ALLOCATED');
    } else if (liveOptionPositions.length > 0) {
      status = 'OPTION_POSITION_STILL_OPEN';
      reasons.push('BROKER_STILL_REPORTS_OPEN_OPTION_POSITION');
    } else if (blockedContracts.has(lifecycle.optionSymbol)) {
      status = 'CONTRACT_HISTORY_AMBIGUOUS';
      reasons.push('EARLIER_LIFECYCLE_EVENT_FOR_CONTRACT_COULD_NOT_BE_ALLOCATED');
    } else if (invalidPriceSymbols.has(lifecycle.optionSymbol)) {
      status = 'OPTION_LOT_PRICE_UNAVAILABLE';
      reasons.push('OPTION_ORDER_EXECUTION_PRICE_UNAVAILABLE');
    } else if (lifecycle.settlementKind === 'UNDERLYING_DELIVERY') {
      const trade = group.underlyingTrades.length === 1 ? group.underlyingTrades[0] : null;
      const evidence = group.settlementEvidence;
      if (group.optionEvents.length !== 1 || group.cashSettlements.length > 0 ||
          evidence.status !== 'BROKER_LEGS_MATCHED' || !trade ||
          !Number.isFinite(trade.price ?? NaN) || !trade.qty) {
        status = 'BROKER_SETTLEMENT_LEGS_NOT_VERIFIED';
        reasons.push('BROKER_SETTLEMENT_LEGS_NOT_VERIFIED');
      } else if (group.underlyingTrades.length === 1 && (sameDayUnderlyingLifecycleCount.get(
        (parseOptionRoot(lifecycle.optionSymbol) || '') + '|' + lifecycle.date
      ) || 0) > 1) {
        status = 'SAME_DAY_UNDERLYING_LIFECYCLE_AMBIGUOUS';
        reasons.push('MULTIPLE_DELIVERIES_FOR_UNDERLYING_ON_SAME_DATE');
      } else if (hasSameDayUnderlyingExecution(
        parsedRoot,
        lifecycle.date,
        input.orders || [],
        input.fills || [],
      )) {
        status = 'SAME_DAY_UNDERLYING_ORDER_AMBIGUOUS';
        reasons.push('UNDERLYING_ORDER_AND_LIFECYCLE_EVENT_SHARE_DATE_WITHOUT_EXECUTION_ORDER');
      }
    } else if (lifecycle.settlementKind === 'CASH_SETTLEMENT') {
      const cashRows = group.cashSettlements;
      if (event.activityType === 'OPEXP' || cashRows.length !== 1 ||
          lifecycle.cashSettlement === null || group.optionEvents.length !== 1 ||
          group.underlyingTrades.length !== 0) {
        status = 'CASH_SETTLEMENT_LEG_MISSING_OR_AMBIGUOUS';
        reasons.push('EXPECTED_ONE_OPTION_EVENT_AND_ONE_CASH_SETTLEMENT_WITHOUT_OPTRD');
      } else if (!INDEX_OPTION_ROOTS.has(parsedRoot)) {
        status = 'CASH_SETTLEMENT_CONTRACT_UNSUPPORTED';
        reasons.push('CASH_SETTLEMENT_MULTIPLIER_NOT_VERIFIED_FOR_CONTRACT_ROOT');
      } else if (event.status.toLowerCase() !== 'executed' ||
          lifecycle.cashSettlement.status.toLowerCase() !== 'executed') {
        status = 'CASH_SETTLEMENT_LEG_MISSING_OR_AMBIGUOUS';
        reasons.push('CASH_SETTLEMENT_OR_OPTION_EVENT_NOT_EXECUTED');
      } else if (dateKey(lifecycle.cashSettlement.date) <= lifecycle.date ||
          !asOfDate || dateKey(lifecycle.cashSettlement.date) > asOfDate) {
        status = 'CASH_SETTLEMENT_LEG_MISSING_OR_AMBIGUOUS';
        reasons.push('CASH_SETTLEMENT_DATE_MUST_FOLLOW_EXPIRATION_AND_BE_PRESENT_IN_BROKER_SNAPSHOT');
      } else if (!Number.isFinite(lifecycle.cashSettlement.netAmount) ||
          Math.abs(lifecycle.cashSettlement.netAmount) <= 0.01) {
        status = 'CASH_SETTLEMENT_AMOUNT_INVALID';
        reasons.push('CASH_SETTLEMENT_AMOUNT_ZERO_OR_INVALID');
      } else if ((optionPositionSide === 'LONG' && lifecycle.cashSettlement.netAmount <= 0) ||
          (optionPositionSide === 'SHORT' && lifecycle.cashSettlement.netAmount >= 0)) {
        status = 'CASH_SETTLEMENT_SIGN_MISMATCH';
        reasons.push('CASH_SETTLEMENT_CASH_DIRECTION_DOES_NOT_MATCH_OPTION_SIDE');
      } else {
        cashSettlement = lifecycle.cashSettlement;
      }
    } else {
      if (event.activityType !== 'OPEXP' || event.status.toLowerCase() !== 'executed' ||
          group.optionEvents.length !== 1 || group.cashSettlements.length > 0 ||
          group.underlyingTrades.length > 0 || group.corporateActions.length > 0 ||
          !optionPositionSide) {
        status = 'CONTRACT_HISTORY_AMBIGUOUS';
        reasons.push('WORTHLESS_EXPIRY_EVENT_NOT_ISOLATED_EXECUTED_OR_OPTION_SIDE_UNKNOWN');
      } else if (!asOfDate || lifecycle.date >= asOfDate) {
        status = 'EXPIRATION_NOT_CONFIRMED_BY_NEXT_DAY';
        reasons.push('PAPER_OPTION_EXPIRY_ACTIVITY_MUST_BE_OBSERVED_ON_A_LATER_DAY');
      }
    }

    if (status === 'PREVIEW_READY' && !optionPositionSide) {
      status = 'OPTION_LOT_SIDE_AMBIGUOUS';
      reasons.push('OPEN_OPTION_FIFO_SIDE_CANNOT_BE_DETERMINED');
    }

    if (status === 'PREVIEW_READY' &&
        (optionPositionSide === 'LONG' || optionPositionSide === 'SHORT')) {
      const allocationSide: 'LONG' | 'SHORT' = optionPositionSide;
      const available = queue.filter(lot => lot.side === allocationSide)
        .reduce((sum, lot) => sum + lot.qty, 0);
      if (available <= QTY_TOLERANCE) {
        status = 'OPTION_LOT_NOT_FOUND';
        reasons.push('NO_OPEN_FIFO_OPTION_LOT_MATCHES_LIFECYCLE_SIDE');
      } else if (available + QTY_TOLERANCE < lifecycle.contracts) {
        status = 'OPTION_LOT_QUANTITY_MISMATCH';
        reasons.push('OPEN_FIFO_OPTION_CONTRACTS_LESS_THAN_LIFECYCLE_QUANTITY');
      } else {
        const allocation = allocateFifoLots(
          inventory,
          lifecycle.optionSymbol,
          allocationSide,
          lifecycle.contracts,
        );
        allocations = allocation.allocations;
        if (allocation.missingContracts > QTY_TOLERANCE) {
          status = 'OPTION_LOT_QUANTITY_MISMATCH';
          reasons.push('FIFO_ALLOCATION_DID_NOT_COVER_FULL_LIFECYCLE_QUANTITY');
        }
      }
    }

    if (status !== 'PREVIEW_READY') {
      blockedContracts.add(lifecycle.optionSymbol);
      // Allocation is only performed after all checks pass; failed previews
      // retain the full FIFO lot quantity for manual review.
      allocations = [];
    }

    const contracts = lifecycle.contracts;
    const premiumAmount = status === 'PREVIEW_READY'
      ? allocations.reduce((sum, allocation) => sum + allocation.premiumAmount, 0)
      : null;
    const openingPremiumPerShare = premiumAmount !== null && contracts > 0
      ? premiumAmount / (contracts * STANDARD_OPTION_MULTIPLIER)
      : null;
    const premiumCashDelta = lifecycle.settlementKind === 'UNDERLYING_DELIVERY' && premiumAmount !== null
      ? optionPositionSide === 'SHORT' ? premiumAmount : -premiumAmount
      : null;
    const trade = lifecycle.settlementKind === 'UNDERLYING_DELIVERY' && group.underlyingTrades.length === 1
      ? group.underlyingTrades[0]
      : null;
    const underlyingExecutionPrice = trade?.price ?? null;
    const underlyingShareDelta = trade?.qty ?? 0;
    const effectiveUnderlyingPrice = premiumCashDelta !== null &&
        underlyingExecutionPrice !== null && Math.abs(underlyingShareDelta) > QTY_TOLERANCE
      ? underlyingExecutionPrice - Math.sign(underlyingShareDelta) *
          premiumCashDelta / Math.abs(underlyingShareDelta)
      : null;
    const settlementCashDelta = lifecycle.settlementKind === 'CASH_SETTLEMENT'
      ? cashSettlement?.netAmount ?? null
      : lifecycle.settlementKind === 'WORTHLESS_EXPIRY' ? 0 : null;
    const optionExitPrice = status !== 'PREVIEW_READY'
      ? null
      : lifecycle.settlementKind === 'UNDERLYING_DELIVERY'
        ? openingPremiumPerShare
        : lifecycle.settlementKind === 'WORTHLESS_EXPIRY'
          ? 0
          : cashSettlement
            ? Math.abs(cashSettlement.netAmount) / (contracts * STANDARD_OPTION_MULTIPLIER)
            : null;
    const optionRealizedPnlPreview = optionExitPrice !== null && optionPositionSide
      ? calculateOptionRealizedPnl(allocations, optionPositionSide, optionExitPrice)
      : null;
    const combinedCashDeltaPreview = lifecycle.settlementKind === 'UNDERLYING_DELIVERY' &&
        premiumCashDelta !== null && trade
      ? trade.netAmount + premiumCashDelta
      : settlementCashDelta;

    results.push({
      activityId: group.activityId,
      date: lifecycle.date,
      optionSymbol: lifecycle.optionSymbol,
      activityType: event.activityType as 'OPASN' | 'OPEXC' | 'OPEXP',
      settlementKind: lifecycle.settlementKind,
      optionPositionSide,
      contracts,
      underlyingSymbol: trade?.symbol || '',
      underlyingShareDelta,
      strikePrice: group.settlementEvidence.strike ?? 0,
      underlyingExecutionPrice: underlyingExecutionPrice ?? 0,
      openingPremiumPerShare,
      premiumAmount,
      premiumCashDelta,
      effectiveUnderlyingPrice,
      combinedCashDeltaPreview,
      optionExitPrice,
      optionRealizedPnlPreview,
      settlementCashDelta,
      allocations,
      pricingSources: [...new Set(allocations.map(allocation => allocation.pricingSource))],
      status,
      reasons,
      feesIncluded: false,
      accountingApplied: false,
    });
  }

  return results;
}
