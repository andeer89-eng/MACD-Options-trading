export type OptionLifecycleClassification =
  | 'ASSIGNMENT_WITH_UNDERLYING_TRADE'
  | 'EXERCISE_WITH_UNDERLYING_TRADE'
  | 'PENDING_UNDERLYING_TRADE'
  | 'EXPIRED_WITHOUT_DELIVERY'
  | 'CORPORATE_ACTION_REPLACEMENT'
  | 'CORPORATE_ACTION'
  | 'CASH_SETTLEMENT'
  | 'UNDERLYING_TRADE_ONLY'
  | 'UNCLASSIFIED';

export interface OptionLifecycleReconciliationEvent {
  activityId: string;
  activityKey?: string;
  activityType: string;
  activitySubType?: string;
  date: string;
  symbol: string;
  qty: number;
  netAmount: number;
  price: number | null;
  status: string;
  description: string;
}

export interface OptionLifecycleSettlementEvidence {
  status: 'BROKER_LEGS_MATCHED' | 'REVIEW_REQUIRED' | 'NOT_APPLICABLE';
  optionType: 'CALL' | 'PUT' | null;
  optionPositionSide: 'LONG' | 'SHORT' | null;
  underlyingAction: 'BUY' | 'SELL' | null;
  expectedUnderlyingShareDelta: number | null;
  reportedUnderlyingShareDelta: number;
  shareDeltaMatches: boolean | null;
  strike: number | null;
  underlyingExecutionPrice: number | null;
  strikePriceMatches: boolean | null;
  expectedUnderlyingCashDelta: number | null;
  reportedUnderlyingCashDelta: number;
  cashDeltaMatches: boolean | null;
  premiumTransferStatus: 'NOT_COMPUTED_FIFO_OPTION_LOT_REQUIRED' | 'NOT_APPLICABLE';
  accountingApplied: false;
  reasons: string[];
}

export interface OptionLifecycleReconciliationGroup {
  activityId: string;
  classification: OptionLifecycleClassification;
  eventCount: number;
  dates: string[];
  optionEvents: OptionLifecycleReconciliationEvent[];
  underlyingTrades: OptionLifecycleReconciliationEvent[];
  corporateActions: OptionLifecycleReconciliationEvent[];
  cashSettlements: OptionLifecycleReconciliationEvent[];
  underlyingShareDelta: number;
  cashDelta: number;
  standardMultiplierCheck: 'MATCH' | 'DIFFERENT_OR_NONSTANDARD' | 'NOT_APPLICABLE';
  settlementEvidence: OptionLifecycleSettlementEvidence;
  requiresFollowUp: boolean;
  accountingApplied: false;
}

const OPTION_EVENT_TYPES = new Set(['OPASN', 'OPEXC', 'OPEXP']);
const DELIVERY_EVENT_TYPES = new Set(['OPASN', 'OPEXC']);
const STANDARD_OPTION_MULTIPLIER = 100;
const QUANTITY_TOLERANCE = 0.00001;
const MONEY_TOLERANCE = 0.01;

function finiteNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function parseStandardOccSymbol(symbol: string): {
  underlying: string;
  optionType: 'CALL' | 'PUT';
  strike: number;
} | null {
  const match = symbol.trim().toUpperCase().match(/^([A-Z]{1,6})\d{6}([CP])(\d{8})$/);
  if (!match) return null;
  const [, underlying, callPut, strikeRaw] = match;
  const strike = Number(strikeRaw) / 1000;
  if (!underlying || !Number.isFinite(strike) || strike <= 0) return null;
  return {
    underlying,
    optionType: callPut === 'C' ? 'CALL' : 'PUT',
    strike,
  };
}

function buildSettlementEvidence(
  optionEvents: OptionLifecycleReconciliationEvent[],
  underlyingTrades: OptionLifecycleReconciliationEvent[],
): OptionLifecycleSettlementEvidence {
  const deliveryEvents = optionEvents.filter(event => DELIVERY_EVENT_TYPES.has(event.activityType));
  const reportedUnderlyingShareDelta = underlyingTrades.reduce((sum, event) => sum + event.qty, 0);
  const reportedUnderlyingCashDelta = underlyingTrades.reduce((sum, event) => sum + event.netAmount, 0);

  if (deliveryEvents.length === 0) {
    return {
      status: 'NOT_APPLICABLE',
      optionType: null,
      optionPositionSide: null,
      underlyingAction: null,
      expectedUnderlyingShareDelta: null,
      reportedUnderlyingShareDelta,
      shareDeltaMatches: null,
      strike: null,
      underlyingExecutionPrice: underlyingTrades.length === 1 ? underlyingTrades[0].price : null,
      strikePriceMatches: null,
      expectedUnderlyingCashDelta: null,
      reportedUnderlyingCashDelta,
      cashDeltaMatches: null,
      premiumTransferStatus: 'NOT_APPLICABLE',
      accountingApplied: false,
      reasons: [],
    };
  }

  const reasons: string[] = [];
  if (deliveryEvents.length !== 1) reasons.push('OPTION_DELIVERY_EVENT_COUNT_NOT_ONE');
  if (underlyingTrades.length !== 1) {
    reasons.push(underlyingTrades.length === 0
      ? 'PAIRED_OPTRD_MISSING'
      : 'PAIRED_OPTRD_AMBIGUOUS');
  }

  const optionEvent = deliveryEvents.length === 1 ? deliveryEvents[0] : null;
  const underlyingTrade = underlyingTrades.length === 1 ? underlyingTrades[0] : null;
  const parsed = optionEvent ? parseStandardOccSymbol(optionEvent.symbol) : null;

  if (optionEvent && optionEvent.status.toLowerCase() !== 'executed') {
    reasons.push('OPTION_EVENT_NOT_EXECUTED');
  }
  if (underlyingTrade && underlyingTrade.status.toLowerCase() !== 'executed') {
    reasons.push('UNDERLYING_TRADE_NOT_EXECUTED');
  }
  if (optionEvent && (!Number.isFinite(optionEvent.qty) ||
      Math.abs(optionEvent.qty) <= QUANTITY_TOLERANCE)) {
    reasons.push('INVALID_OPTION_CONTRACT_QUANTITY');
  }
  if (optionEvent && optionEvent.activityType === 'OPASN' && optionEvent.qty <= 0) {
    reasons.push('ASSIGNMENT_QUANTITY_SIGN_UNEXPECTED');
  }
  if (optionEvent && optionEvent.activityType === 'OPEXC' && optionEvent.qty >= 0) {
    reasons.push('EXERCISE_QUANTITY_SIGN_UNEXPECTED');
  }
  if (optionEvent && !parsed) reasons.push('STANDARD_OCC_SYMBOL_UNAVAILABLE');

  let expectedUnderlyingShareDelta: number | null = null;
  let underlyingAction: 'BUY' | 'SELL' | null = null;
  let optionPositionSide: 'LONG' | 'SHORT' | null = null;
  if (optionEvent && parsed && Math.abs(optionEvent.qty) > QUANTITY_TOLERANCE) {
    optionPositionSide = optionEvent.activityType === 'OPASN' ? 'SHORT' : 'LONG';
    const direction = (parsed.optionType === 'CALL' ? 1 : -1) *
      (optionEvent.activityType === 'OPEXC' ? 1 : -1);
    expectedUnderlyingShareDelta = direction *
      Math.abs(optionEvent.qty) * STANDARD_OPTION_MULTIPLIER;
    underlyingAction = expectedUnderlyingShareDelta > 0 ? 'BUY' : 'SELL';
  }

  let shareDeltaMatches: boolean | null = null;
  let strikePriceMatches: boolean | null = null;
  let expectedUnderlyingCashDelta: number | null = null;
  let cashDeltaMatches: boolean | null = null;
  let underlyingExecutionPrice: number | null = null;
  if (underlyingTrade) {
    if (parsed && underlyingTrade.symbol !== parsed.underlying) {
      reasons.push('UNDERLYING_SYMBOL_MISMATCH');
    }
    if (expectedUnderlyingShareDelta !== null) {
      shareDeltaMatches = Math.abs(
        underlyingTrade.qty - expectedUnderlyingShareDelta,
      ) <= QUANTITY_TOLERANCE;
      if (!shareDeltaMatches) reasons.push('UNDERLYING_SHARE_DELTA_MISMATCH');
    }
    underlyingExecutionPrice = underlyingTrade.price;
    if (underlyingTrade.price === null || !Number.isFinite(underlyingTrade.price) ||
        underlyingTrade.price <= 0) {
      reasons.push('UNDERLYING_EXECUTION_PRICE_MISSING');
    } else if (parsed) {
      strikePriceMatches = Math.abs(underlyingTrade.price - parsed.strike) <= MONEY_TOLERANCE;
      if (!strikePriceMatches) reasons.push('UNDERLYING_PRICE_DOES_NOT_MATCH_STRIKE');
      expectedUnderlyingCashDelta = -underlyingTrade.qty * underlyingTrade.price;
      cashDeltaMatches = Math.abs(
        underlyingTrade.netAmount - expectedUnderlyingCashDelta,
      ) <= MONEY_TOLERANCE;
      if (!cashDeltaMatches) reasons.push('UNDERLYING_CASH_DELTA_MISMATCH');
    }
  }

  return {
    status: reasons.length === 0 ? 'BROKER_LEGS_MATCHED' : 'REVIEW_REQUIRED',
    optionType: parsed?.optionType || null,
    optionPositionSide,
    underlyingAction,
    expectedUnderlyingShareDelta,
    reportedUnderlyingShareDelta,
    shareDeltaMatches,
    strike: parsed?.strike ?? null,
    underlyingExecutionPrice,
    strikePriceMatches,
    expectedUnderlyingCashDelta,
    reportedUnderlyingCashDelta,
    cashDeltaMatches,
    premiumTransferStatus: 'NOT_COMPUTED_FIFO_OPTION_LOT_REQUIRED',
    accountingApplied: false,
    reasons,
  };
}

/**
 * Groups broker lifecycle rows by Alpaca's shared activity ID.
 *
 * The output is diagnostic evidence only. It deliberately does not create fills,
 * mutate position quantities, or calculate realized P&L. A matched OPTRD leg is
 * not complete accounting: premium transfer still requires the opening option
 * lot and its FIFO cost/credit basis.
 */
export function classifyOptionLifecycleActivities(
  input: OptionLifecycleReconciliationEvent[],
): OptionLifecycleReconciliationGroup[] {
  const groups = new Map<string, OptionLifecycleReconciliationEvent[]>();
  for (const raw of input || []) {
    const activityId = String(raw?.activityId || '').trim();
    const activityType = String(raw?.activityType || '').trim().toUpperCase();
    if (!activityId || !activityType) continue;
    const event: OptionLifecycleReconciliationEvent = {
      activityId,
      activityKey: raw.activityKey || [activityId, activityType, String(raw.symbol || '').toUpperCase()].join('|'),
      activityType,
      activitySubType: String(raw.activitySubType || '').trim().toUpperCase() || undefined,
      date: String(raw.date || ''),
      symbol: String(raw.symbol || '').trim().toUpperCase(),
      qty: finiteNumber(raw.qty),
      netAmount: finiteNumber(raw.netAmount),
      price: raw.price === null || raw.price === undefined ? null : finiteNumber(raw.price),
      status: String(raw.status || ''),
      description: String(raw.description || ''),
    };
    const existing = groups.get(activityId) || [];
    existing.push(event);
    groups.set(activityId, existing);
  }

  return [...groups.entries()].map(([activityId, rows]) => {
    const events = rows.slice().sort((a, b) =>
      a.date.localeCompare(b.date) ||
      a.activityType.localeCompare(b.activityType) ||
      a.symbol.localeCompare(b.symbol),
    );
    const optionEvents = events.filter(event => OPTION_EVENT_TYPES.has(event.activityType));
    const assignments = optionEvents.filter(event => event.activityType === 'OPASN');
    const exercises = optionEvents.filter(event => event.activityType === 'OPEXC');
    const expirations = optionEvents.filter(event => event.activityType === 'OPEXP');
    const underlyingTrades = events.filter(event => event.activityType === 'OPTRD');
    const corporateActions = events.filter(event => event.activityType === 'OPCA');
    const cashSettlements = events.filter(event => event.activityType === 'OPCSH');

    let classification: OptionLifecycleClassification = 'UNCLASSIFIED';
    if (corporateActions.length >= 2 && new Set(corporateActions.map(event => event.symbol)).size >= 2) {
      classification = 'CORPORATE_ACTION_REPLACEMENT';
    } else if (assignments.length > 0 && underlyingTrades.length > 0) {
      classification = 'ASSIGNMENT_WITH_UNDERLYING_TRADE';
    } else if (exercises.length > 0 && underlyingTrades.length > 0) {
      classification = 'EXERCISE_WITH_UNDERLYING_TRADE';
    } else if ((assignments.length > 0 || exercises.length > 0) &&
        cashSettlements.length > 0 && underlyingTrades.length === 0) {
      classification = 'CASH_SETTLEMENT';
    } else if ((assignments.length > 0 || exercises.length > 0) && underlyingTrades.length === 0) {
      classification = 'PENDING_UNDERLYING_TRADE';
    } else if (expirations.length > 0) {
      classification = 'EXPIRED_WITHOUT_DELIVERY';
    } else if (cashSettlements.length > 0) {
      classification = 'CASH_SETTLEMENT';
    } else if (corporateActions.length > 0) {
      classification = 'CORPORATE_ACTION';
    } else if (underlyingTrades.length > 0) {
      classification = 'UNDERLYING_TRADE_ONLY';
    }

    const expectedStandardShares = optionEvents
      .filter(event => event.activityType === 'OPASN' || event.activityType === 'OPEXC')
      .reduce((sum, event) => sum + Math.abs(event.qty) * STANDARD_OPTION_MULTIPLIER, 0);
    const actualUnderlyingShares = underlyingTrades.reduce((sum, event) => sum + Math.abs(event.qty), 0);
    const standardMultiplierCheck: OptionLifecycleReconciliationGroup['standardMultiplierCheck'] =
      expectedStandardShares === 0 || underlyingTrades.length === 0
        ? 'NOT_APPLICABLE'
        : Math.abs(expectedStandardShares - actualUnderlyingShares) <= QUANTITY_TOLERANCE
          ? 'MATCH'
          : 'DIFFERENT_OR_NONSTANDARD';

    const settlementEvidence = buildSettlementEvidence(optionEvents, underlyingTrades);
    const requiresFollowUp = optionEvents.length > 0 ||
      corporateActions.length > 0 ||
      cashSettlements.length > 0 ||
      underlyingTrades.length > 0 ||
      classification === 'UNCLASSIFIED';

    return {
      activityId,
      classification,
      eventCount: events.length,
      dates: [...new Set(events.map(event => event.date))].sort(),
      optionEvents,
      underlyingTrades,
      corporateActions,
      cashSettlements,
      underlyingShareDelta: underlyingTrades.reduce((sum, event) => sum + event.qty, 0),
      cashDelta: events.reduce((sum, event) => sum + event.netAmount, 0),
      standardMultiplierCheck,
      settlementEvidence,
      requiresFollowUp,
      accountingApplied: false as const,
    };
  }).sort((a, b) => a.dates[0]?.localeCompare(b.dates[0] || '') || a.activityId.localeCompare(b.activityId));
}
