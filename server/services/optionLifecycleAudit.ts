import { parseOccOptionSymbol } from '../../src/utils/alpacaJournalSync.ts';
import { digestShadowInput } from './shadowInputManifest.ts';

export type OptionLifecycleActivityType =
  | 'OPASN' | 'OPEXC' | 'OPEXP' | 'OPTRD' | 'OPCA' | 'OPCSH';

export interface OptionLifecycleAuditEventInput {
  ownerId?: string;
  activityId: string;
  activityKey?: string;
  activityType: string;
  activitySubType?: string;
  date: string;
  symbol?: string | null;
  qty: number;
  netAmount: number;
  price: number | null;
  status: string;
  description?: string;
  source?: string;
  eventDigest?: string;
  schemaVersion?: number;
}

export interface OptionLifecycleSyncManifestInput {
  syncId: string;
  ownerId: string;
  source: string;
  mode: string;
  fetchedAt: string;
  historyComplete: boolean;
  historyError?: string | null;
  receivedCount: number;
  uniqueEventCount: number;
  eventDigest: string;
  syncDigest: string;
}

export interface OptionLifecycleBrokerPosition {
  symbol: string;
  qty: number;
  side?: string;
  asset_class?: string;
}

export type OptionLifecycleClassification =
  | 'ASSIGNMENT'
  | 'EXERCISE'
  | 'EXPIRATION'
  | 'OPTION_TRADE'
  | 'OPTION_CORPORATE_ACTION'
  | 'OPTION_CASH_SETTLEMENT'
  | 'UNCLASSIFIED';

export type OptionLifecycleReview =
  | 'EQUITY_INVENTORY_REVIEW_REQUIRED'
  | 'EXPIRY_ASSIGNMENT_CROSS_CHECK_REQUIRED'
  | 'OPTION_TRADE_CORRELATION_REQUIRED'
  | 'CONTRACT_ADJUSTMENT_REVIEW_REQUIRED'
  | 'CASH_SETTLEMENT_REVIEW_REQUIRED'
  | 'MISSING_OCC_SYMBOL'
  | 'UNCLASSIFIED_EVENT';

export interface OptionLifecycleAuditEvent {
  activityId: string;
  activityType: string;
  date: string;
  symbol: string | null;
  qty: number;
  netAmount: number;
  price: number | null;
  status: string;
  description: string;
  classification: OptionLifecycleClassification;
  review: OptionLifecycleReview;
  occ: {
    underlying: string;
    expiration: string;
    optionType: 'PUT' | 'CALL';
    strike: number;
  } | null;
  currentOptionPositionQty: number | null;
  currentUnderlyingPositionQty: number | null;
  relatedSameDayLifecycleEventIds: string[];
  activityKey: string;
  notes: string[];
}

const ALLOWED_TYPES = new Set<OptionLifecycleActivityType>([
  'OPASN', 'OPEXC', 'OPEXP', 'OPTRD', 'OPCA', 'OPCSH',
]);
const DEFAULT_MAX_SYNC_AGE_MS = 24 * 60 * 60 * 1000;

function syncManifestPayload(sync: OptionLifecycleSyncManifestInput): Record<string, unknown> {
  return {
    schemaVersion: 1,
    syncId: sync.syncId,
    ownerId: sync.ownerId,
    source: sync.source,
    mode: sync.mode,
    fetchedAt: sync.fetchedAt,
    historyComplete: sync.historyComplete,
    historyError: sync.historyError || null,
    receivedCount: sync.receivedCount,
    uniqueEventCount: sync.uniqueEventCount,
    eventDigest: sync.eventDigest,
  };
}

function eventPayload(event: OptionLifecycleAuditEventInput): Record<string, unknown> {
  const schemaVersion = Number(event.schemaVersion || 1);
  const base = {
    activityId: event.activityId,
    activityType: event.activityType,
    date: event.date,
    symbol: event.symbol || '',
    qty: event.qty,
    netAmount: event.netAmount,
    price: event.price,
    status: event.status,
    description: event.description || '',
    source: event.source || 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
  };
  if (schemaVersion === 1) return { schemaVersion: 1, ...base };
  return {
    schemaVersion: 2,
    activityKey: event.activityKey || [event.activityId, event.activityType, event.symbol || ''].join('|'),
    activityId: event.activityId,
    activityType: event.activityType,
    activitySubType: event.activitySubType || '',
    date: event.date,
    symbol: event.symbol || '',
    qty: event.qty,
    netAmount: event.netAmount,
    price: event.price,
    status: event.status,
    description: event.description || '',
    source: event.source || 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
  };
}

function classify(type: string): {
  classification: OptionLifecycleClassification;
  review: OptionLifecycleReview;
  note: string;
} {
  switch (type) {
    case 'OPASN':
      return {
        classification: 'ASSIGNMENT',
        review: 'EQUITY_INVENTORY_REVIEW_REQUIRED',
        note: 'Assignment can create or remove underlying shares; compare the activity with broker equity positions and cash records. This audit does not synthesize the share delta, option closing fill, or cash effect.',
      };
    case 'OPEXC':
      return {
        classification: 'EXERCISE',
        review: 'EQUITY_INVENTORY_REVIEW_REQUIRED',
        note: 'Exercise can create or remove underlying shares; this audit does not synthesize a share quantity.',
      };
    case 'OPEXP':
      return {
        classification: 'EXPIRATION',
        review: 'EXPIRY_ASSIGNMENT_CROSS_CHECK_REQUIRED',
        note: 'Expiration alone is not proof of a zero-share settlement; check adjacent assignment/exercise and broker position events.',
      };
    case 'OPTRD':
      return {
        classification: 'OPTION_TRADE',
        review: 'OPTION_TRADE_CORRELATION_REQUIRED',
        note: 'Alpaca identifies OPTRD as option trade activity paired with assignment/exercise; correlate by contract and date before journal accounting.',
      };
    case 'OPCA':
      return {
        classification: 'OPTION_CORPORATE_ACTION',
        review: 'CONTRACT_ADJUSTMENT_REVIEW_REQUIRED',
        note: 'Option corporate actions may replace or adjust OCC contracts; do not assume a standard 100-share deliverable.',
      };
    case 'OPCSH':
      return {
        classification: 'OPTION_CASH_SETTLEMENT',
        review: 'CASH_SETTLEMENT_REVIEW_REQUIRED',
        note: 'Cash settlement is kept separate from physical underlying-share inventory.',
      };
    default:
      return {
        classification: 'UNCLASSIFIED',
        review: 'UNCLASSIFIED_EVENT',
        note: 'Unsupported activity type; manual review is required.',
      };
  }
}

function signedPositionQty(position: OptionLifecycleBrokerPosition): number {
  const qty = Number(position.qty);
  return String(position.side || '').toLowerCase() === 'short' ? -Math.abs(qty) : qty;
}

export function buildOptionLifecycleAudit(input: {
  ownerId: string;
  events: OptionLifecycleAuditEventInput[];
  syncManifest: OptionLifecycleSyncManifestInput | null;
  brokerPositions: OptionLifecycleBrokerPosition[];
  asOf?: Date;
  maxSyncAgeMs?: number;
  historyTruncated?: boolean;
  currentBrokerHistoryComplete?: boolean;
  currentBrokerHistoryError?: string;
}): {
  schemaVersion: 1;
  mode: 'PAPER';
  asOf: string;
  coverage: {
    syncManifestPresent: boolean;
    historyComplete: boolean;
    historyError: string | null;
    currentBrokerHistoryComplete: boolean;
    currentBrokerHistoryError: string | null;
    syncFetchedAt: string | null;
    syncAgeMs: number | null;
    syncStale: boolean;
    expectedUniqueEventCount: number | null;
    observedEventCount: number;
    historyTruncated: boolean;
    syncManifestIntegrityVerified: boolean;
    eventIntegrityVerified: boolean;
    eventDigestMatchesSync: boolean | null;
    eventCountMatchesSync: boolean | null;
    integrityVerified: boolean;
    reconciliationComplete: boolean;
  };
  events: OptionLifecycleAuditEvent[];
  summary: {
    totalEvents: number;
    assignmentEvents: number;
    exerciseEvents: number;
    expirationEvents: number;
    optionTradeEvents: number;
    corporateActionEvents: number;
    cashSettlementEvents: number;
    unclassifiedEvents: number;
    equityInventoryReviews: number;
    expiryCrossChecks: number;
    contractAdjustmentReviews: number;
    cashSettlementReviews: number;
    missingOccSymbols: number;
  };
  limitations: string[];
} {
  const now = input.asOf || new Date();
  const historyTruncated = Boolean(input.historyTruncated);
  const manifest = input.syncManifest;
  const syncFetchedAtMs = manifest ? Date.parse(manifest.fetchedAt) : NaN;
  const syncAgeMs = Number.isFinite(syncFetchedAtMs) ? Math.max(0, now.getTime() - syncFetchedAtMs) : null;
  const syncStale = syncAgeMs === null || syncAgeMs > (input.maxSyncAgeMs ?? DEFAULT_MAX_SYNC_AGE_MS);

  const syncManifestIntegrityVerified = Boolean(manifest &&
    manifest.ownerId === input.ownerId &&
    manifest.source === 'ALPACA_PAPER_ACCOUNT_ACTIVITY' &&
    manifest.mode === 'PAPER' &&
    Number.isFinite(syncFetchedAtMs) &&
    typeof manifest.historyComplete === 'boolean' &&
    Number.isInteger(manifest.receivedCount) && manifest.receivedCount >= 0 &&
    Number.isInteger(manifest.uniqueEventCount) && manifest.uniqueEventCount >= 0 &&
    /^[a-f0-9]{64}$/.test(manifest.eventDigest) &&
    manifest.syncDigest === digestShadowInput(syncManifestPayload(manifest)));

  let eventIntegrityVerified = true;
  const eventDigests: string[] = [];
  const seenEventKeys = new Set<string>();
  for (const event of input.events) {
    const type = String(event.activityType || '').toUpperCase();
    const schemaVersion = Number(event.schemaVersion || 1);
    const symbol = String(event.symbol || '').trim().toUpperCase();
    const activityKey = schemaVersion === 1
      ? String(event.activityId || '')
      : String(event.activityKey || [event.activityId, type, symbol].join('|'));
    if (!event.activityId || !activityKey || seenEventKeys.has(activityKey) ||
        event.ownerId !== input.ownerId ||
        event.source !== 'ALPACA_PAPER_ACCOUNT_ACTIVITY' ||
        ![1, 2].includes(schemaVersion) ||
        !Number.isFinite(Date.parse(event.date)) ||
        !Number.isFinite(Number(event.qty)) || !Number.isFinite(Number(event.netAmount)) ||
        !Number.isFinite(Number(event.price === null || event.price === undefined ? 0 : event.price)) ||
        !ALLOWED_TYPES.has(type as OptionLifecycleActivityType) ||
        event.eventDigest !== digestShadowInput(eventPayload({ ...event, schemaVersion }))) {
      eventIntegrityVerified = false;
      continue;
    }
    seenEventKeys.add(activityKey);
    eventDigests.push(String(event.eventDigest));
  }

  const observedEventCount = input.events.length;
  const eventCountMatchesSync = manifest ? observedEventCount === manifest.uniqueEventCount : null;
  const eventDigestMatchesSync = manifest
    ? digestShadowInput(eventDigests.sort()) === manifest.eventDigest
    : null;
  const integrityVerified = Boolean(syncManifestIntegrityVerified && eventIntegrityVerified &&
    !historyTruncated && (manifest?.historyComplete !== true ||
      (eventCountMatchesSync === true && eventDigestMatchesSync === true)));

  const positionsBySymbol = new Map<string, number>();
  for (const position of input.brokerPositions) {
    const symbol = String(position.symbol || '').trim().toUpperCase();
    const qty = signedPositionQty(position);
    if (!symbol || !Number.isFinite(qty)) continue;
    positionsBySymbol.set(symbol, (positionsBySymbol.get(symbol) || 0) + qty);
  }

  const initial = input.events.map((event) => {
    const type = String(event.activityType || '').toUpperCase();
    const symbol = String(event.symbol || '').trim().toUpperCase();
    const parsed = symbol ? parseOccOptionSymbol(symbol) : null;
    const occ = parsed?.isOption ? {
      underlying: parsed.underlying,
      expiration: parsed.expiration,
      optionType: parsed.optionType,
      strike: parsed.strike,
    } : null;
    const mapped = classify(type);
    const notes = [mapped.note];
    if (!occ && ['OPASN', 'OPEXC', 'OPEXP', 'OPTRD'].includes(type)) {
      notes.push('No parseable standard OCC contract symbol is available; deliverable details remain unknown.');
    }
    if (type === 'OPCA' && !symbol) {
      notes.push('The legacy account-activity payload omitted the adjusted contract symbol; retrieve the full corporate-action details before matching old and new contracts.');
    }
    return {
      event,
      type,
      symbol: symbol || null,
      occ,
      classification: mapped.classification,
      review: symbol ? mapped.review : 'MISSING_OCC_SYMBOL' as const,
      notes,
    };
  });

  const sameDayGroups = new Map<string, string[]>();
  for (const row of initial) {
    const underlying = row.occ?.underlying ||
      (row.type === 'OPTRD' ? String(row.symbol || '').toUpperCase() : '');
    if (!underlying) continue;
    const key = row.event.date.slice(0, 10) + ':' + underlying;
    const list = sameDayGroups.get(key) || [];
    list.push([
      row.event.activityId,
      row.type,
      String(row.symbol || ''),
    ].join('|'));
    sameDayGroups.set(key, list);
  }

  const events: OptionLifecycleAuditEvent[] = initial.map((row) => {
    const underlyingQty = row.occ ? positionsBySymbol.get(row.occ.underlying) ?? null : null;
    const optionQty = row.symbol ? positionsBySymbol.get(row.symbol) ?? null : null;
    const relatedUnderlying = row.occ?.underlying ||
      (row.type === 'OPTRD' ? String(row.symbol || '').toUpperCase() : '');
    const relatedKey = relatedUnderlying ? row.event.date.slice(0, 10) + ':' + relatedUnderlying : '';
    const currentEventRef = [row.event.activityId, row.type, String(row.symbol || '')].join('|');
    const relatedIds = relatedKey && ['OPTRD', 'OPASN', 'OPEXC', 'OPEXP'].includes(row.type)
      ? (sameDayGroups.get(relatedKey) || []).filter(ref => ref !== currentEventRef)
      : [];
    if (row.occ && (row.type === 'OPASN' || row.type === 'OPEXC') && underlyingQty === null) {
      row.notes.push('No current underlying position exists; this does not prove a historical assignment/exercise mismatch because the shares may since have been closed.');
    }
    return {
      activityId: row.event.activityId,
      activityKey: String(row.event.activityKey || [row.event.activityId, row.type, row.symbol || ''].join('|')),
      activityType: row.type,
      activitySubType: String(row.event.activitySubType || '').toUpperCase() || undefined,
      date: row.event.date,
      symbol: row.symbol,
      qty: row.event.qty,
      netAmount: row.event.netAmount,
      price: row.event.price,
      status: row.event.status,
      description: String(row.event.description || ''),
      classification: row.classification,
      review: row.review,
      occ: row.occ,
      currentOptionPositionQty: row.symbol ? optionQty : null,
      currentUnderlyingPositionQty: underlyingQty,
      relatedSameDayLifecycleEventIds: relatedIds,
      notes: row.notes,
    };
  });

  const count = (type: OptionLifecycleClassification) => events.filter(event => event.classification === type).length;
  const summary = {
    totalEvents: events.length,
    assignmentEvents: count('ASSIGNMENT'),
    exerciseEvents: count('EXERCISE'),
    expirationEvents: count('EXPIRATION'),
    optionTradeEvents: count('OPTION_TRADE'),
    corporateActionEvents: count('OPTION_CORPORATE_ACTION'),
    cashSettlementEvents: count('OPTION_CASH_SETTLEMENT'),
    unclassifiedEvents: count('UNCLASSIFIED'),
    equityInventoryReviews: events.filter(event => event.review === 'EQUITY_INVENTORY_REVIEW_REQUIRED').length,
    expiryCrossChecks: events.filter(event => event.review === 'EXPIRY_ASSIGNMENT_CROSS_CHECK_REQUIRED').length,
    contractAdjustmentReviews: events.filter(event => event.review === 'CONTRACT_ADJUSTMENT_REVIEW_REQUIRED').length,
    cashSettlementReviews: events.filter(event => event.review === 'CASH_SETTLEMENT_REVIEW_REQUIRED').length,
    missingOccSymbols: events.filter(event => event.review === 'MISSING_OCC_SYMBOL').length,
  };

  return {
    schemaVersion: 1,
    mode: 'PAPER',
    asOf: now.toISOString(),
    coverage: {
      syncManifestPresent: Boolean(manifest),
      historyComplete: manifest?.historyComplete === true && input.currentBrokerHistoryComplete !== false,
      historyError: String(manifest?.historyError || input.currentBrokerHistoryError || '') || null,
      currentBrokerHistoryComplete: input.currentBrokerHistoryComplete === true,
      currentBrokerHistoryError: String(input.currentBrokerHistoryError || '') || null,
      syncFetchedAt: manifest?.fetchedAt || null,
      syncAgeMs,
      syncStale,
      expectedUniqueEventCount: manifest ? manifest.uniqueEventCount : null,
      observedEventCount,
      historyTruncated,
      syncManifestIntegrityVerified,
      eventIntegrityVerified,
      eventDigestMatchesSync,
      eventCountMatchesSync,
      integrityVerified,
      reconciliationComplete: integrityVerified && manifest?.historyComplete === true && input.currentBrokerHistoryComplete === true && !syncStale,
    },
    events,
    summary,
    limitations: [
      'This endpoint is a read-only lifecycle audit, not a share/cash ledger and not an accounting journal.',
      'Assignment and exercise are flagged for equity inventory reconciliation; no share quantities, cost basis or realized P&L are synthesized.',
      'Current positions are a point-in-time snapshot and cannot prove what holdings existed on the historical lifecycle date.',
      'Adjusted/non-standard contracts and corporate actions require source deliverable details; standard OCC parsing alone is insufficient.',
      'A complete broker activity sync is not proof that lifecycle effects have been reconciled into the execution ledger or trade journal.',
    ],
  };
}
