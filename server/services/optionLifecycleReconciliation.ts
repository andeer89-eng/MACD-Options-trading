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
  requiresFollowUp: boolean;
  accountingApplied: false;
}

const OPTION_EVENT_TYPES = new Set(['OPASN', 'OPEXC', 'OPEXP']);

function finiteNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

/**
 * Groups broker lifecycle rows by Alpaca's shared activity ID.
 *
 * The output is diagnostic evidence only. It deliberately does not create fills,
 * mutate position quantities, or calculate realized P&L.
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
      .reduce((sum, event) => sum + Math.abs(event.qty) * 100, 0);
    const actualUnderlyingShares = underlyingTrades.reduce((sum, event) => sum + Math.abs(event.qty), 0);
    const standardMultiplierCheck = expectedStandardShares === 0 || underlyingTrades.length === 0
      ? 'NOT_APPLICABLE'
      : expectedStandardShares === actualUnderlyingShares
        ? 'MATCH'
        : 'DIFFERENT_OR_NONSTANDARD';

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
      standardMultiplierCheck: standardMultiplierCheck as OptionLifecycleReconciliationGroup['standardMultiplierCheck'],
      requiresFollowUp: classification === 'PENDING_UNDERLYING_TRADE' ||
        classification === 'UNDERLYING_TRADE_ONLY' ||
        classification === 'CORPORATE_ACTION_REPLACEMENT' ||
        classification === 'CORPORATE_ACTION' ||
        classification === 'CASH_SETTLEMENT' ||
        classification === 'UNCLASSIFIED' ||
        standardMultiplierCheck === 'DIFFERENT_OR_NONSTANDARD',
      accountingApplied: false as const,
    };
  }).sort((a, b) => a.dates[0]?.localeCompare(b.dates[0] || '') || a.activityId.localeCompare(b.activityId));
}
