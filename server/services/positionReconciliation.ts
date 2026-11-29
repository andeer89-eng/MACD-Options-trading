export interface PositionReconciliationLifecycleActivity {
  activityId: string;
  activityKey?: string;
  activityType: string;
  date: string;
  symbol: string;
  qty: number | string;
  netAmount: number | string;
  status: string;
}

export interface PositionReconciliationLifecycleEvidence {
  events: PositionReconciliationLifecycleActivity[];
  sourceHistoryComplete: boolean;
  ledgerHistoryComplete: boolean;
  fetchedAt: string | null;
  asOf: string;
  maxAgeMs?: number;
}

export interface PositionReconciliationInput {
  brokerPositions: Array<{ symbol: string; qty: number | string; side?: string; asset_class?: string }>;
  orders: Array<{ clientOrderId: string; events: Array<{ eventType: string; symbol: string; payload?: Record<string, unknown> }> }>;
  optionLifecycle?: PositionReconciliationLifecycleEvidence;
}

export type PositionReconciliationClassification =
  | 'LEDGER_NET_EQUALS_BROKER'
  | 'LIFECYCLE_NET_EQUALS_BROKER'
  | 'LEDGER_AND_LIFECYCLE_NET_EQUALS_BROKER'
  | 'UNATTRIBUTED_OR_EXTERNAL_ACTIVITY'
  | 'UNEXPLAINED_VARIANCE';

export interface PositionReconciliationRow {
  symbol: string;
  assetClass: string;
  brokerQty: number;
  ledgerNetFillQty: number;
  lifecycleNetQty: number;
  reconciledNetQty: number;
  unexplainedQty: number;
  appFillCount: number;
  lifecycleActivityCount: number;
  lifecycleCashDelta: number;
  classification: PositionReconciliationClassification;
}

const EPSILON = 0.000001;
const DEFAULT_MAX_LIFECYCLE_AGE_MS = 24 * 60 * 60 * 1000;
const OCC_SYMBOL = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;

function lifecycleEvidenceState(evidence?: PositionReconciliationLifecycleEvidence) {
  if (!evidence) {
    return {
      eligible: false,
      ageMs: null as number | null,
      reason: 'OPTION_LIFECYCLE_EVIDENCE_NOT_SUPPLIED',
    };
  }
  const asOfMs = Date.parse(evidence.asOf);
  const fetchedAtMs = evidence.fetchedAt ? Date.parse(evidence.fetchedAt) : NaN;
  if (!evidence.sourceHistoryComplete || !evidence.ledgerHistoryComplete) {
    return {
      eligible: false,
      ageMs: null as number | null,
      reason: 'OPTION_LIFECYCLE_HISTORY_INCOMPLETE',
    };
  }
  if (!Number.isFinite(asOfMs) || !Number.isFinite(fetchedAtMs)) {
    return {
      eligible: false,
      ageMs: null as number | null,
      reason: 'OPTION_LIFECYCLE_SYNC_TIMESTAMP_INVALID',
    };
  }
  const ageMs = asOfMs - fetchedAtMs;
  if (ageMs < -60_000 || ageMs > (evidence.maxAgeMs ?? DEFAULT_MAX_LIFECYCLE_AGE_MS)) {
    return {
      eligible: false,
      ageMs,
      reason: 'OPTION_LIFECYCLE_SYNC_STALE_OR_AFTER_POSITION_SNAPSHOT',
    };
  }
  return { eligible: true, ageMs: Math.max(0, ageMs), reason: null };
}

/**
 * Compares broker positions with application fills plus verified option-lifecycle
 * underlying-share activities. Only executed OPTRD share movements are included.
 *
 * The projection never synthesizes option deliverables from the standard 100x
 * multiplier. It uses the broker-reported signed OPTRD share quantity and keeps
 * the lifecycle cash amounts as evidence; it does not post cash or realized P&L.
 */
export function buildPositionReconciliation(input: PositionReconciliationInput) {
  const broker = new Map<string, { qty: number; assetClass: string }>();
  for (const position of input.brokerPositions) {
    const symbol = String(position.symbol || '').trim().toUpperCase();
    const rawQty = Number(position.qty);
    if (!symbol || !Number.isFinite(rawQty)) {
      throw new Error('Broker positions contain a missing symbol or invalid quantity; reconciliation is inconclusive.');
    }
    const signedQty = String(position.side || '').toLowerCase() === 'short' ? -Math.abs(rawQty) : rawQty;
    const previous = broker.get(symbol);
    broker.set(symbol, {
      qty: (previous?.qty || 0) + signedQty,
      assetClass: String(position.asset_class || previous?.assetClass || 'unknown'),
    });
  }

  const ledger = new Map<string, { qty: number; count: number }>();
  const fillActivityKeys = new Set<string>();
  for (const order of input.orders) {
    for (const event of order.events) {
      if (event.eventType !== 'FILL_RECORDED') continue;
      const symbol = String(event.symbol || '').trim().toUpperCase();
      const payload = event.payload || {};
      const qty = Number(payload.qty);
      const side = String(payload.side || '').toLowerCase();
      if (!symbol || !Number.isFinite(qty) || qty <= 0 ||
          !['buy', 'buy_to_cover', 'sell', 'sell_short'].includes(side)) {
        throw new Error(`Ledger contains an invalid fill for order ${order.clientOrderId}; reconciliation is inconclusive.`);
      }
      const signed = side === 'buy' || side === 'buy_to_cover' ? qty : -qty;
      const current = ledger.get(symbol) || { qty: 0, count: 0 };
      current.qty += signed;
      current.count++;
      ledger.set(symbol, current);
      const activityId = String(payload.activityId || '').trim();
      if (activityId) fillActivityKeys.add(`${activityId}|${symbol}`);
    }
  }

  const lifecycleEvidence = lifecycleEvidenceState(input.optionLifecycle);
  const lifecycle = new Map<string, { qty: number; count: number; cashDelta: number }>();
  let lifecycleActivityCount = 0;
  let lifecycleDuplicateFillCount = 0;
  let lifecycleUnderlyingTradeCount = 0;
  let lifecyclePendingGroupCount = 0;
  let lifecycleUnpairedTradeCount = 0;
  let lifecycleNonStandardDeliverableCount = 0;
  let lifecycleCashDelta = 0;
  let lifecycleUnderlyingTradeCashDelta = 0;
  let lifecycleCashSettlementDelta = 0;
  let lifecycleCorporateActionCashDelta = 0;
  let lifecycleUnderlyingShareDelta = 0;
  let lifecycleOptionContractEventCount = 0;
  let lifecycleCashSettlementCount = 0;
  let lifecycleCorporateActionCount = 0;

  if (input.optionLifecycle && lifecycleEvidence.eligible) {
    const unique = new Map<string, PositionReconciliationLifecycleActivity>();
    for (const raw of input.optionLifecycle.events || []) {
      const activityId = String(raw?.activityId || '').trim();
      const activityType = String(raw?.activityType || '').trim().toUpperCase();
      const symbol = String(raw?.symbol || '').trim().toUpperCase();
      const activityKey = String(raw?.activityKey || [activityId, activityType, symbol].join('|'));
      const date = String(raw?.date || '');
      const status = String(raw?.status || '').trim().toLowerCase();
      const qty = Number(raw?.qty);
      const netAmount = Number(raw?.netAmount);
      if (!activityId || !activityType || !activityKey || !Number.isFinite(Date.parse(date)) ||
          !Number.isFinite(qty) || !Number.isFinite(netAmount) ||
          !['OPASN', 'OPEXC', 'OPEXP', 'OPTRD', 'OPCA', 'OPCSH'].includes(activityType)) {
        throw new Error('Option lifecycle history contains a malformed activity; position reconciliation is inconclusive.');
      }
      const event = { ...raw, activityId, activityType, activityKey, symbol, date, status, qty, netAmount };
      const previous = unique.get(activityKey);
      if (previous) {
        const same = previous.activityId === event.activityId &&
          previous.activityType === event.activityType &&
          String(previous.symbol || '').trim().toUpperCase() === symbol &&
          Number(previous.qty) === qty &&
          Number(previous.netAmount) === netAmount &&
          String(previous.status || '').trim().toLowerCase() === status;
        if (!same) {
          throw new Error('Option lifecycle history contains conflicting records for one activity key.');
        }
        continue;
      }
      unique.set(activityKey, event);
    }

    const groups = new Map<string, PositionReconciliationLifecycleActivity[]>();
    for (const event of unique.values()) {
      lifecycleActivityCount++;
      lifecycleCashDelta += Number(event.netAmount);
      const type = String(event.activityType).toUpperCase();
      if (['OPASN', 'OPEXC', 'OPEXP'].includes(type)) lifecycleOptionContractEventCount++;
      if (type === 'OPCSH') {
        lifecycleCashSettlementCount++;
        lifecycleCashSettlementDelta += Number(event.netAmount);
      }
      if (type === 'OPCA') {
        lifecycleCorporateActionCount++;
        lifecycleCorporateActionCashDelta += Number(event.netAmount);
      }
      const rows = groups.get(event.activityId) || [];
      rows.push(event);
      groups.set(event.activityId, rows);
    }

    for (const [activityId, rows] of groups) {
      const assignments = rows.filter(row => String(row.activityType).toUpperCase() === 'OPASN');
      const exercises = rows.filter(row => String(row.activityType).toUpperCase() === 'OPEXC');
      const underlyingTrades = rows.filter(row => String(row.activityType).toUpperCase() === 'OPTRD');
      const physicalLifecycleEvents = [...assignments, ...exercises];
      const isUnambiguousPhysicalLifecycle =
        physicalLifecycleEvents.length === 1 &&
        physicalLifecycleEvents.every(event => String(event.status || '').trim().toLowerCase() === 'executed');

      if ((assignments.length > 0 || exercises.length > 0) && underlyingTrades.length === 0) {
        lifecyclePendingGroupCount++;
      }
      if (underlyingTrades.length > 0 && !isUnambiguousPhysicalLifecycle) {
        lifecycleUnpairedTradeCount++;
      }
      if (underlyingTrades.length === 0) continue;

      for (const trade of underlyingTrades) {
        const symbol = String(trade.symbol || '').trim().toUpperCase();
        const qty = Number(trade.qty);
        const netAmount = Number(trade.netAmount);
        if (!symbol || OCC_SYMBOL.test(symbol) || !/^[A-Z][A-Z0-9.\-]{0,14}$/.test(symbol) ||
            !Number.isFinite(qty) || Math.abs(qty) <= EPSILON ||
            !Number.isFinite(netAmount) || String(trade.status || '').trim().toLowerCase() !== 'executed') {
          throw new Error(`Option lifecycle OPTRD activity ${activityId} is not a valid executed underlying-share movement.`);
        }
        lifecycleUnderlyingTradeCount++;
        lifecycleUnderlyingTradeCashDelta += netAmount;

        const fillKey = `${String(trade.activityId).trim()}|${symbol}`;
        if (fillActivityKeys.has(fillKey)) {
          lifecycleDuplicateFillCount++;
          continue;
        }
        const current = lifecycle.get(symbol) || { qty: 0, count: 0, cashDelta: 0 };
        current.qty += qty;
        current.count++;
        current.cashDelta += netAmount;
        lifecycle.set(symbol, current);
        lifecycleUnderlyingShareDelta += qty;
      }

      if (isUnambiguousPhysicalLifecycle) {
        const contractCount = Math.abs(Number(assignments[0]?.qty ?? exercises[0]?.qty));
        const actualShares = underlyingTrades.reduce((sum, trade) => sum + Math.abs(Number(trade.qty)), 0);
        if (contractCount > 0 && Math.abs(actualShares - contractCount * 100) > EPSILON) {
          lifecycleNonStandardDeliverableCount++;
        }
      }
    }
  }

  const symbols = new Set([...broker.keys(), ...ledger.keys(), ...lifecycle.keys()]);
  const rows: PositionReconciliationRow[] = [...symbols].sort().map(symbol => {
    const brokerPosition = broker.get(symbol);
    const ledgerPosition = ledger.get(symbol);
    const lifecyclePosition = lifecycle.get(symbol);
    const brokerQty = brokerPosition?.qty || 0;
    const ledgerNetFillQty = ledgerPosition?.qty || 0;
    const lifecycleNetQty = lifecyclePosition?.qty || 0;
    const reconciledNetQty = ledgerNetFillQty + lifecycleNetQty;
    const unexplainedQty = Number((brokerQty - reconciledNetQty).toFixed(8));
    const appFillCount = ledgerPosition?.count || 0;
    const lifecycleCount = lifecyclePosition?.count || 0;
    const hasFillProvenance = appFillCount > 0;
    const hasLifecycleProvenance = lifecycleCount > 0;
    const equal = Math.abs(unexplainedQty) <= EPSILON;
    const classification: PositionReconciliationClassification = equal && hasFillProvenance && hasLifecycleProvenance
      ? 'LEDGER_AND_LIFECYCLE_NET_EQUALS_BROKER'
      : equal && hasLifecycleProvenance
        ? 'LIFECYCLE_NET_EQUALS_BROKER'
        : equal && hasFillProvenance
          ? 'LEDGER_NET_EQUALS_BROKER'
          : !hasFillProvenance && !hasLifecycleProvenance && Math.abs(brokerQty) > EPSILON
            ? 'UNATTRIBUTED_OR_EXTERNAL_ACTIVITY'
            : 'UNEXPLAINED_VARIANCE';
    return {
      symbol,
      assetClass: brokerPosition?.assetClass || 'not_currently_held',
      brokerQty: Number(brokerQty.toFixed(8)),
      ledgerNetFillQty: Number(ledgerNetFillQty.toFixed(8)),
      lifecycleNetQty: Number(lifecycleNetQty.toFixed(8)),
      reconciledNetQty: Number(reconciledNetQty.toFixed(8)),
      unexplainedQty,
      appFillCount,
      lifecycleActivityCount: lifecycleCount,
      lifecycleCashDelta: Number((lifecyclePosition?.cashDelta || 0).toFixed(2)),
      classification,
    };
  });

  const matchedRows = rows.filter(row => [
    'LEDGER_NET_EQUALS_BROKER',
    'LIFECYCLE_NET_EQUALS_BROKER',
    'LEDGER_AND_LIFECYCLE_NET_EQUALS_BROKER',
  ].includes(row.classification));
  const summary = {
    symbols: rows.length,
    ledgerNetEqualsBroker: rows.filter(row => row.classification === 'LEDGER_NET_EQUALS_BROKER').length,
    lifecycleNetEqualsBroker: rows.filter(row => row.classification === 'LIFECYCLE_NET_EQUALS_BROKER').length,
    ledgerAndLifecycleNetEqualsBroker: rows.filter(row => row.classification === 'LEDGER_AND_LIFECYCLE_NET_EQUALS_BROKER').length,
    matchedPositionProvenance: matchedRows.length,
    unattributedOrExternalActivity: rows.filter(row => row.classification === 'UNATTRIBUTED_OR_EXTERNAL_ACTIVITY').length,
    unexplainedVariance: rows.filter(row => row.classification === 'UNEXPLAINED_VARIANCE').length,
  };

  return {
    rows,
    summary,
    optionLifecycle: {
      supplied: Boolean(input.optionLifecycle),
      evidenceApplied: Boolean(input.optionLifecycle && lifecycleEvidence.eligible),
      evidenceReason: lifecycleEvidence.reason,
      sourceHistoryComplete: input.optionLifecycle?.sourceHistoryComplete ?? null,
      ledgerHistoryComplete: input.optionLifecycle?.ledgerHistoryComplete ?? null,
      syncFetchedAt: input.optionLifecycle?.fetchedAt ?? null,
      syncAgeMs: lifecycleEvidence.ageMs,
      activityCount: lifecycleActivityCount,
      underlyingTradeCount: lifecycleUnderlyingTradeCount,
      pendingAssignmentExerciseGroups: lifecyclePendingGroupCount,
      unpairedUnderlyingTradeGroups: lifecycleUnpairedTradeCount,
      duplicateFillActivitiesSkipped: lifecycleDuplicateFillCount,
      nonStandardDeliverableGroups: lifecycleNonStandardDeliverableCount,
      underlyingShareDelta: Number(lifecycleUnderlyingShareDelta.toFixed(8)),
      underlyingTradeCashDelta: Number(lifecycleUnderlyingTradeCashDelta.toFixed(2)),
      cashSettlementDelta: Number(lifecycleCashSettlementDelta.toFixed(2)),
      corporateActionCashDelta: Number(lifecycleCorporateActionCashDelta.toFixed(2)),
      totalObservedCashDelta: Number(lifecycleCashDelta.toFixed(2)),
      optionContractEventCount: lifecycleOptionContractEventCount,
      cashSettlementEventCount: lifecycleCashSettlementCount,
      corporateActionEventCount: lifecycleCorporateActionCount,
      requiresFollowUp: Boolean(input.optionLifecycle && !lifecycleEvidence.eligible) ||
        lifecyclePendingGroupCount > 0 || lifecycleUnpairedTradeCount > 0 ||
        lifecycleNonStandardDeliverableCount > 0 || lifecycleOptionContractEventCount > 0 ||
        lifecycleCashSettlementCount > 0 || lifecycleCorporateActionCount > 0,
    },
    interpretation: 'Broker position quantities are compared with application order fills and, when the complete option-lifecycle source and local history are fresh, broker-reported executed OPTRD underlying-share movements. Lifecycle OPTRD rows are de-duplicated against order fills by activity ID and symbol. Cash deltas are evidence only, not a cash-balance reconciliation or realized P&L posting. Adjusted contract deliverables, option contract position effects, opening holdings, transfers, and corporate actions may still require follow-up.',
  };
}
