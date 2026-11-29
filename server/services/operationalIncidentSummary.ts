export type OperationalIncidentSeverity = 'INFO' | 'WARNING' | 'CRITICAL';
export type OperationalIncidentMode = 'REVIEW_EVIDENCE' | 'READ_ONLY_RECONCILIATION' | 'STOP_AND_ESCALATE' | 'MANUAL_REVIEW';

export interface OperationalIncident {
  incidentId: string;
  alertId: string;
  type: string;
  category: string;
  severity: OperationalIncidentSeverity;
  status: 'ACTIVE' | 'RESOLVED';
  title: string;
  message: string;
  source: string;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  occurrenceCount: number;
  mode: OperationalIncidentMode;
  nextStep: string;
  recoveryEndpoint: string | null;
  evidence: Record<string, string | number | boolean | null>;
}

const EVIDENCE_KEYS = new Set([
  'clientOrderId', 'brokerOrderId', 'symbol', 'runId', 'auditId', 'classification',
  'snapshotAt', 'brokenAtSequence', 'brokerQty', 'ledgerNetFillQty',
  'unexplainedQty', 'failed', 'errorCount', 'status',
]);

function safeEvidence(value: unknown): Record<string, string | number | boolean | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!EVIDENCE_KEYS.has(key)) continue;
    if (typeof item === 'string') result[key] = item.slice(0, 180);
    else if (typeof item === 'boolean') result[key] = item;
    else if (typeof item === 'number' && Number.isFinite(item)) result[key] = item;
    else if (item === null) result[key] = null;
  }
  return result;
}

function recoveryFor(type: string): {
  category: string;
  mode: OperationalIncidentMode;
  nextStep: string;
  recoveryEndpoint: string | null;
} {
  switch (type) {
    case 'LEDGER_CHAIN_INVALID':
    case 'EXECUTION_LEDGER_INTEGRITY_FAILURE':
      return {
        category: 'LEDGER_INTEGRITY',
        mode: 'STOP_AND_ESCALATE',
        nextStep: 'Do not rewrite or backfill the affected event chain. Preserve broker IDs and hashes, keep automated execution disarmed through the operator control, and escalate for forensic review before resuming.',
        recoveryEndpoint: null,
      };
    case 'ORDER_RECONCILIATION_FAILURE':
      return {
        category: 'ORDER_RECONCILIATION',
        mode: 'REVIEW_EVIDENCE',
        nextStep: 'Inspect the immutable order ledger for the client_order_id, verify broker order/fill completeness, then allow the next leased worker attempt. Do not resubmit the order to “fix” reconciliation.',
        recoveryEndpoint: '/api/alpaca/orders/{clientOrderId}/ledger',
      };
    case 'RECONCILIATION_WORKER_FAILURE':
      return {
        category: 'WORKER_INFRASTRUCTURE',
        mode: 'REVIEW_EVIDENCE',
        nextStep: 'Inspect worker status and persisted run history, confirm the distributed lease has expired or been released, and review the error evidence before relying on the next scheduled attempt.',
        recoveryEndpoint: '/api/alpaca/reconciliation/worker-status',
      };
    case 'POSITION_QUANTITY_VARIANCE':
    case 'UNATTRIBUTED_POSITION':
    case 'POSITION_RECONCILIATION_UNAVAILABLE':
      return {
        category: 'POSITION_RECONCILIATION',
        mode: 'READ_ONLY_RECONCILIATION',
        nextStep: 'Refresh the Paper overview and rerun the read-only position reconciliation. Compare broker quantity with verified application fills and lifecycle evidence; never adjust broker quantities or synthesize fills to clear the alert.',
        recoveryEndpoint: '/api/alpaca/reconciliation/positions',
      };
    case 'OPTION_LIFECYCLE_ACCOUNTING_FOLLOW_UP':
      return {
        category: 'OPTION_LIFECYCLE',
        mode: 'READ_ONLY_RECONCILIATION',
        nextStep: 'Resync Paper lifecycle activities, follow the complete event pagination, and inspect the settlement preview and FIFO evidence. Keep adjusted/non-standard deliverables and incomplete opening lots in manual review.',
        recoveryEndpoint: '/api/alpaca/option-lifecycle/reconciliation',
      };
    case 'BROKER_INDEX_COVERAGE_GAP':
    case 'EXECUTION_INDEX_COVERAGE_GAP':
      return {
        category: 'BROKER_DATA_COVERAGE',
        mode: 'READ_ONLY_RECONCILIATION',
        nextStep: 'Run a fresh broker/index coverage audit and compare complete Paper broker history with the persisted order index. Backfill only after reviewing missing IDs and preserving the original source evidence.',
        recoveryEndpoint: '/api/alpaca/reconciliation/coverage-audit',
      };
    case 'ACCOUNT_INTEGRITY_FAILURE':
      return {
        category: 'ACCOUNT_INTEGRITY',
        mode: 'READ_ONLY_RECONCILIATION',
        nextStep: 'Run the account-wide integrity audit and inspect each invalid, missing, unverifiable, or index-mismatch finding. Do not silently recreate or mutate ledger events.',
        recoveryEndpoint: '/api/alpaca/reconciliation/integrity-audit',
      };
    default:
      return {
        category: 'UNCLASSIFIED',
        mode: 'MANUAL_REVIEW',
        nextStep: 'Preserve this alert and its source evidence. Identify the owning subsystem and alert contract before taking any recovery action.',
        recoveryEndpoint: null,
      };
  }
}

function severityRank(value: unknown): number {
  return value === 'CRITICAL' ? 3 : value === 'WARNING' ? 2 : 1;
}

export function buildOperationalIncidentSummary(input: {
  alerts: Array<Record<string, any>>;
  worker?: Record<string, any> | null;
  latestPersistedRun?: Record<string, any> | null;
  asOf?: Date;
}) {
  const asOf = input.asOf || new Date();
  const incidents: OperationalIncident[] = (Array.isArray(input.alerts) ? input.alerts : [])
    .filter(alert => alert && typeof alert === 'object' && !Array.isArray(alert))
    .map(alert => {
      const alertId = String(alert.alertId || '').slice(0, 128);
      const type = String(alert.type || 'UNKNOWN').slice(0, 96);
      const recovery = recoveryFor(type);
      const status = alert.status === 'RESOLVED' ? 'RESOLVED' as const : 'ACTIVE' as const;
      const severity = alert.severity === 'CRITICAL' || alert.severity === 'WARNING'
        ? alert.severity as OperationalIncidentSeverity
        : 'INFO' as const;
      return {
        incidentId: alertId || `unidentified:${type}`,
        alertId,
        type,
        category: recovery.category,
        severity,
        status,
        title: String(alert.title || type).slice(0, 180),
        message: String(alert.message || '').slice(0, 1000),
        source: String(alert.source || 'UNKNOWN').slice(0, 120),
        firstSeenAt: typeof alert.firstSeenAt === 'string' ? alert.firstSeenAt : null,
        lastSeenAt: typeof alert.lastSeenAt === 'string' ? alert.lastSeenAt : null,
        occurrenceCount: Number.isSafeInteger(alert.occurrenceCount) && alert.occurrenceCount > 0
          ? Math.min(1_000_000, alert.occurrenceCount)
          : 1,
        ...recovery,
        evidence: safeEvidence(alert.evidence),
      };
    })
    .sort((a, b) =>
      (a.status === b.status ? 0 : a.status === 'ACTIVE' ? -1 : 1) ||
      severityRank(b.severity) - severityRank(a.severity) ||
      String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')) ||
      a.incidentId.localeCompare(b.incidentId)
    );

  const active = incidents.filter(item => item.status === 'ACTIVE');
  const criticalCount = active.filter(item => item.severity === 'CRITICAL').length;
  const warningCount = active.filter(item => item.severity === 'WARNING').length;
  const infoCount = active.filter(item => item.severity === 'INFO').length;
  const healthStatus = criticalCount > 0 ? 'CRITICAL'
    : warningCount > 0 ? 'DEGRADED'
    : 'HEALTHY';

  const workerLastRun = input.worker && typeof input.worker.lastRun === 'object'
    ? input.worker.lastRun
    : null;
  const persistedRun = input.latestPersistedRun || null;
  const processRunAt = Date.parse(String(workerLastRun?.completedAt || workerLastRun?.startedAt || ''));
  const persistedRunAt = Date.parse(String(persistedRun?.completedAt || persistedRun?.startedAt || ''));
  const latestRun = Number.isFinite(processRunAt) &&
      (!Number.isFinite(persistedRunAt) || processRunAt >= persistedRunAt)
    ? workerLastRun
    : persistedRun;

  return {
    generatedAt: asOf.toISOString(),
    mode: 'PAPER' as const,
    healthStatus,
    summary: {
      activeCount: active.length,
      criticalCount,
      warningCount,
      infoCount,
      resolvedCount: incidents.length - active.length,
    },
    worker: {
      running: input.worker?.running === true,
      intervalMs: Number.isFinite(Number(input.worker?.intervalMs))
        ? Number(input.worker?.intervalMs)
        : null,
      latestRunSource: latestRun === workerLastRun && latestRun
        ? 'PROCESS_MEMORY'
        : latestRun ? 'PERSISTED_LEDGER' : 'NONE',
      latestRun,
      persistenceAvailable: Boolean(persistedRun),
    },
    incidents,
    recoveryIsAdvisory: true as const,
    autoRemediation: false as const,
    brokerSideEffects: false as const,
  };
}
