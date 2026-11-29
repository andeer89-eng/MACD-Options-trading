export type PaperReleaseGateStatus = 'PASS' | 'PARTIAL' | 'BLOCKED' | 'FAIL';
export type PaperReleaseGateId =
  | 'SAFETY'
  | 'RISK'
  | 'MARKET_DATA'
  | 'EXECUTION'
  | 'ACCOUNTING'
  | 'BACKTESTING'
  | 'QUANT_VALIDATION'
  | 'OPERATIONS'
  | 'PAPER_RELEASE';

export interface PaperReleaseGateCriterion {
  id: PaperReleaseGateId;
  title: string;
  status: PaperReleaseGateStatus;
  blocking: boolean;
  summary: string;
  evidence: string[];
  requiredActions: string[];
}

export interface PaperReleaseGateInput {
  assessedAt?: Date;
  broker: {
    configured: boolean;
    mode: string;
    paperViolation: boolean;
    fetchedAt?: string;
    accountAvailable: boolean;
    orderHistoryComplete: boolean;
    portfolioHistoryComplete: boolean;
    fillHistoryComplete: boolean;
    optionLifecycleHistoryComplete: boolean;
  };
  deployment: {
    botExecutionEnabled: boolean;
    killSwitchEnabled: boolean;
  };
  ownerControl?: {
    stockBotEnabled: boolean;
    optionBotEnabled: boolean;
    killSwitchEnabled: boolean;
    version: number;
  } | null;
  risk?: {
    allowNewEntries: boolean;
    status: 'OK' | 'CAUTION' | 'HALTED' | 'DATA_INVALID';
    reasons: string[];
    evaluatedAt: string;
  } | null;
  ledger: {
    configured: boolean;
    latestIntegrityAudit?: Record<string, any> | null;
    latestCoverageAudit?: Record<string, any> | null;
    latestReconciliationRun?: Record<string, any> | null;
  };
  operations: {
    activeAlerts: Array<Record<string, any>>;
    workerConfigured: boolean;
    workerRunning: boolean;
    workerHistoryAvailable: boolean;
    latestWorkerRun?: Record<string, any> | null;
  };
  paperSmokeTest?: {
    status: 'PASS' | 'FAIL';
    mode: 'PAPER';
    accountFingerprint: string;
    completedAt: string;
    evidenceDigest: string;
    testCases: string[];
    operatorId: string;
    reviewerId: string;
  } | null;
}

const REQUIRED_PAPER_SMOKE_CASES = [
  'PAPER_PREFLIGHT_AND_ACCOUNT_IDENTITY',
  'STOCK_ORDER_INTENT_SUBMIT_AND_FILL_RECONCILIATION',
  'OPTION_SHORT_PUT_ORDER_INTENT_AND_OPRA_QUOTE_GUARD',
  'PARTIAL_FILL_AND_CANCEL_RECONCILIATION',
  'TIMEOUT_IDEMPOTENCY_AND_RECOVERY',
  'POSITION_AND_CASH_RECONCILIATION',
  'OPTION_LIFECYCLE_RECONCILIATION',
  'KILL_SWITCH_AND_DISARM_VERIFICATION',
] as const;

function criterion(
  id: PaperReleaseGateId,
  title: string,
  status: PaperReleaseGateStatus,
  summary: string,
  evidence: string[],
  requiredActions: string[] = [],
): PaperReleaseGateCriterion {
  return { id, title, status, blocking: status !== 'PASS', summary, evidence, requiredActions };
}

function hasCleanIntegrityAudit(audit?: Record<string, any> | null): boolean {
  return Boolean(audit && audit.status === 'completed' && audit.coverageComplete === true &&
    audit.integrityStatus === 'CLEAN' && Number(audit.exceptionCount) === 0 &&
    Number(audit.scanned) >= 0);
}

function hasCleanCoverageAudit(audit?: Record<string, any> | null): boolean {
  return Boolean(audit && audit.status === 'completed' && audit.coverageComplete === true &&
    Number(audit.findingsCount) === 0 && Number(audit.brokerMissingClientOrderId) === 0);
}

function validSmokeEvidence(input: PaperReleaseGateInput['paperSmokeTest']): boolean {
  if (!input || input.status !== 'PASS' || input.mode !== 'PAPER' ||
      !/^[a-f0-9]{64}$/.test(input.evidenceDigest) ||
      !/^[a-f0-9]{16,64}$/.test(input.accountFingerprint) ||
      !Number.isFinite(Date.parse(input.completedAt)) ||
      !input.operatorId || !input.reviewerId || input.operatorId === input.reviewerId) return false;
  const cases = new Set(input.testCases);
  return REQUIRED_PAPER_SMOKE_CASES.every(name => cases.has(name));
}

/**
 * The gate never equates implementation presence or fixture tests with a
 * controlled Paper rehearsal. PASS means the supplied evidence satisfies the
 * criterion; PARTIAL means the control is implemented but operational proof is
 * incomplete; BLOCKED means required evidence is absent; FAIL means a hard
 * safety/integrity condition is contradicted.
 */
export function evaluatePaperProductionReleaseGate(input: PaperReleaseGateInput) {
  const assessedAt = (input.assessedAt || new Date()).toISOString();
  const evidence: string[] = [
    'Assessment is read-only and does not submit, cancel, amend or replace broker orders.',
    'No Live Trading validation or Live order routing is permitted by this release gate.',
  ];

  const accountPaperVerified = input.broker.configured &&
    input.broker.mode === 'PAPER' &&
    input.broker.paperViolation !== true &&
    input.broker.accountAvailable;

  const ownerDisarmed = Boolean(input.ownerControl) &&
    input.ownerControl?.stockBotEnabled === false &&
    input.ownerControl?.optionBotEnabled === false;

  const safetyContradiction = input.broker.mode !== 'PAPER' ||
    input.broker.paperViolation ||
    input.deployment.botExecutionEnabled ||
    input.ownerControl?.stockBotEnabled === true ||
    input.ownerControl?.optionBotEnabled === true;

  const safety = safetyContradiction
    ? criterion('SAFETY', 'Safety and disarm controls', 'FAIL',
        'The release gate detected a non-Paper mode, Paper endpoint violation, or an enabled autonomous execution control.',
        [
          `broker.mode=${input.broker.mode || 'UNKNOWN'}`,
          `deployment.botExecutionEnabled=${input.deployment.botExecutionEnabled}`,
          `owner STOCK armed=${String(input.ownerControl?.stockBotEnabled ?? 'UNKNOWN')}`,
          `owner OPTION armed=${String(input.ownerControl?.optionBotEnabled ?? 'UNKNOWN')}`,
        ],
        ['Do not certify. Restore Paper-only configuration, disarm both bots and inspect the server execution master gate.'])
    : !accountPaperVerified || !ownerDisarmed
      ? criterion('SAFETY', 'Safety and disarm controls', 'BLOCKED',
          'Paper account identity and both owner-scoped disarm flags could not be verified.',
          [`broker.configured=${input.broker.configured}`, `ownerControlAvailable=${Boolean(input.ownerControl)}`],
          ['Verify the Alpaca Paper account and persistent owner trading-control record.'])
      : criterion('SAFETY', 'Safety and disarm controls', 'PASS',
          'Alpaca Paper account verified, STOCK and OPTION are disarmed, and deployment autonomous execution is disabled.',
          [
            'broker.mode=PAPER',
            'paperViolation=false',
            `ownerControl.version=${input.ownerControl!.version}`,
            'deployment.botExecutionEnabled=false',
          ]);

  const risk = !input.risk
    ? criterion('RISK', 'Unified portfolio and per-trade risk', 'BLOCKED',
        'A current portfolio risk assessment is unavailable.',
        [],
        ['Verify complete broker account and equity-history inputs, then rerun the release assessment.'])
    : input.risk.status === 'DATA_INVALID' || !input.risk.allowNewEntries
      ? criterion('RISK', 'Unified portfolio and per-trade risk', 'BLOCKED',
          'The current risk engine is fail-closed or blocks new entries; release cannot rely on incomplete risk inputs.',
          [`risk.status=${input.risk.status}`, ...input.risk.reasons.slice(0, 5)],
          ['Resolve stale/missing risk inputs or active risk limits and rerun the assessment.'])
      : criterion('RISK', 'Unified portfolio and per-trade risk', 'PARTIAL',
          'Risk engine evaluates the current account snapshot, but a controlled Paper order rehearsal is still required to verify risk checks at the actual order boundary.',
          [`risk.status=${input.risk.status}`, `risk.evaluatedAt=${input.risk.evaluatedAt}`, ...input.risk.reasons.slice(0, 5)],
          ['Complete the Paper rehearsal cases for per-trade, portfolio-level and short-put collateral rejection.']);

  const historiesComplete = input.broker.orderHistoryComplete &&
    input.broker.portfolioHistoryComplete &&
    input.broker.fillHistoryComplete &&
    input.broker.optionLifecycleHistoryComplete;

  const marketData = criterion('MARKET_DATA', 'Market data freshness and provenance', 'BLOCKED',
    'The release assessment has no fresh, entitlement-verified OPRA quote sample and end-to-end underlying market-data freshness proof.',
    [
      `brokerSnapshotFetchedAt=${input.broker.fetchedAt || 'UNKNOWN'}`,
      `orderHistoryComplete=${input.broker.orderHistoryComplete}`,
      `portfolioHistoryComplete=${input.broker.portfolioHistoryComplete}`,
      `fillHistoryComplete=${input.broker.fillHistoryComplete}`,
      `optionLifecycleHistoryComplete=${input.broker.optionLifecycleHistoryComplete}`,
    ],
    ['Verify an entitled OPRA feed with fresh quote timestamps, non-crossed NBBO, positive sizes, spread/delta guards and underlying candle provenance during the authorized Paper rehearsal.']);

  const integrityClean = hasCleanIntegrityAudit(input.ledger.latestIntegrityAudit);
  const coverageClean = hasCleanCoverageAudit(input.ledger.latestCoverageAudit);
  const executionReady = input.ledger.configured && historiesComplete &&
    integrityClean && coverageClean &&
    input.ledger.latestReconciliationRun?.status === 'completed';
  const execution = executionReady
    ? criterion('EXECUTION', 'Order lifecycle, idempotency and recovery', 'PARTIAL',
        'Persistent ledger, complete broker histories, clean integrity/coverage audits and a completed reconciliation run are present; actual Paper partial-fill and timeout recovery remain unproven.',
        [
          'executionLedger=configured',
          'broker histories=complete',
          `integrityAudit=${input.ledger.latestIntegrityAudit?.auditId || 'UNKNOWN'} CLEAN`,
          `coverageAudit=${input.ledger.latestCoverageAudit?.auditId || 'UNKNOWN'} CLEAN`,
          `reconciliationRun=${input.ledger.latestReconciliationRun?.runId || 'UNKNOWN'} completed`,
        ],
        ['Complete actual Paper submit/fill, partial fill, cancel, timeout-idempotency and recovery scenarios.'])
    : criterion('EXECUTION', 'Order lifecycle, idempotency and recovery', 'BLOCKED',
        'Execution evidence is incomplete: ledger configuration, broker-history completeness, integrity audit, coverage audit or persisted reconciliation success is missing.',
        [
          `executionLedgerConfigured=${input.ledger.configured}`,
          `brokerHistoriesComplete=${historiesComplete}`,
          `integrityAuditClean=${integrityClean}`,
          `coverageAuditClean=${coverageClean}`,
          `latestReconciliationStatus=${input.ledger.latestReconciliationRun?.status || 'MISSING'}`,
        ],
        ['Configure the persistent ledger, complete all broker histories, run clean integrity and coverage audits, and complete a reconciliation run.']);

  const activeLifecycleFollowUp = input.operations.activeAlerts.some(alert =>
    alert.status === 'ACTIVE' && alert.type === 'OPTION_LIFECYCLE_ACCOUNTING_FOLLOW_UP');
  const accounting = historiesComplete && !activeLifecycleFollowUp
    ? criterion('ACCOUNTING', 'Cash, fills, positions and option lifecycle accounting', 'PARTIAL',
        'Broker histories are complete and no lifecycle follow-up alert is active; fixture coverage exists, but Paper accounting has not been exercised end-to-end and fees/adjusted deliverables retain limitations.',
        [
          'broker order, portfolio and fill histories complete',
          'option lifecycle source history complete',
          'no active OPTION_LIFECYCLE_ACCOUNTING_FOLLOW_UP alert',
          'fixture regression coverage: short PUT assignment, long CALL exercise, short CALL assignment, long PUT exercise',
        ],
        ['Verify cash, positions, fills and FIFO premium transfer in the controlled Paper rehearsal; manually review adjusted deliverables and fees.'])
    : criterion('ACCOUNTING', 'Cash, fills, positions and option lifecycle accounting', 'BLOCKED',
        'Accounting evidence is incomplete or an OPTION lifecycle follow-up remains active.',
        [
          `brokerHistoriesComplete=${historiesComplete}`,
          `activeOptionLifecycleFollowUp=${activeLifecycleFollowUp}`,
        ],
        ['Complete the lifecycle sync and FIFO/position reconciliation; resolve the alert only when source evidence supports it.']);

  const backtesting = criterion('BACKTESTING', 'Causal backtesting and fill realism', 'PARTIAL',
    'Causal strategy engine and explicit backtest fill-model implementation are present in the validated Wave 2 code line; production release still needs a strategy-specific, reproducible OOS run with the current cost assumptions.',
    ['Implementation milestones: PR #82 causal strategy engine; PR #83 backtest fill model.'],
    ['Attach a reproducible strategy-specific OOS report with prefix-invariance, slippage, fees, spread and partial-fill sensitivity.']);

  const quant = criterion('QUANT_VALIDATION', 'Walk-forward and statistical robustness', 'PARTIAL',
    'Walk-forward optimization, statistical robustness and adaptive-strategy controls are integrated; no independent strategy-level promotion dossier is attached to this release assessment.',
    ['Implementation milestones: PR #84 walk-forward; PR #85 statistical robustness; PR #86 adaptive strategies.'],
    ['Attach preregistered OOS/WF results, PBO/DSR or equivalent robustness evidence and separate STOCK/OPTION promotion decisions.']);

  const activeCritical = input.operations.activeAlerts.filter(alert =>
    alert.status === 'ACTIVE' && alert.severity === 'CRITICAL').length;
  const workerHealthy = input.operations.workerConfigured &&
    input.operations.workerHistoryAvailable &&
    !input.operations.workerRunning &&
    input.operations.latestWorkerRun?.status === 'completed';
  const operations = activeCritical > 0
    ? criterion('OPERATIONS', 'Observability and incident recovery', 'FAIL',
        'At least one active critical operational incident is present.',
        [`activeCriticalAlerts=${activeCritical}`],
        ['Resolve the underlying critical incident with new evidence; do not merely dismiss its alert.'])
    : workerHealthy
      ? criterion('OPERATIONS', 'Observability and incident recovery', 'PARTIAL',
          'Incident dashboard and persisted worker history are available with no active critical alert; external on-call delivery and restart/recovery drills remain unverified.',
          [
            'incident dashboard and authenticated incident API available',
            `workerRun=${input.operations.latestWorkerRun?.runId || 'UNKNOWN'} completed`,
            `activeAlerts=${input.operations.activeAlerts.filter(alert => alert.status === 'ACTIVE').length}`,
          ],
          ['Verify alert delivery and incident response ownership; complete a worker restart/lease recovery drill.'])
      : criterion('OPERATIONS', 'Observability and incident recovery', 'BLOCKED',
          'Worker persistence, latest successful run or incident evidence is unavailable.',
          [
            `workerConfigured=${input.operations.workerConfigured}`,
            `workerHistoryAvailable=${input.operations.workerHistoryAvailable}`,
            `workerRunning=${input.operations.workerRunning}`,
            `latestRunStatus=${input.operations.latestWorkerRun?.status || 'MISSING'}`,
          ],
          ['Restore persistent worker history and complete a successful reconciliation/incident recovery drill.']);

  const smokeValid = validSmokeEvidence(input.paperSmokeTest);
  const paperRelease = smokeValid
    ? criterion('PAPER_RELEASE', 'Controlled Paper release rehearsal', 'PARTIAL',
        'A two-person Paper rehearsal manifest is present; final release remains blocked until every other criterion is PASS and the evidence is independently reviewed.',
        [
          `paperSmokeTestAt=${input.paperSmokeTest!.completedAt}`,
          `accountFingerprint=${input.paperSmokeTest!.accountFingerprint}`,
          `evidenceDigest=${input.paperSmokeTest!.evidenceDigest}`,
          'operator and reviewer identities differ',
        ],
        ['Independently review the rehearsal evidence and require every other gate to reach PASS.'])
    : criterion('PAPER_RELEASE', 'Controlled Paper release rehearsal', 'BLOCKED',
        'No complete, two-person, account-bound Paper smoke-test evidence is recorded. Deterministic CI fixtures are not a substitute.',
        [],
        [
          'Obtain explicit authorization for a controlled Alpaca Paper rehearsal; do not run the browser OPTION cycle without order-routing approval.',
          'Record all required rehearsal cases, Paper account fingerprint, evidence digest, operator and independent reviewer.',
          'Keep Live Trading disabled; this gate never authorizes live execution.',
        ]);

  const gates = [safety, risk, marketData, execution, accounting, backtesting, quant, operations, paperRelease];
  const counts = {
    total: gates.length,
    pass: gates.filter(gate => gate.status === 'PASS').length,
    partial: gates.filter(gate => gate.status === 'PARTIAL').length,
    blocked: gates.filter(gate => gate.status === 'BLOCKED').length,
    fail: gates.filter(gate => gate.status === 'FAIL').length,
  };
  const releaseReady = gates.every(gate => gate.status === 'PASS');
  return {
    schemaVersion: 1 as const,
    assessedAt,
    mode: 'PAPER' as const,
    certificationStatus: releaseReady ? 'ELIGIBLE_FOR_INDEPENDENT_SIGN_OFF' as const : 'NOT_CERTIFIED' as const,
    releaseReady,
    summary: counts,
    gates,
    requiredPaperSmokeCases: [...REQUIRED_PAPER_SMOKE_CASES],
    limitations: [
      'PASS is granted only for evidence verified by this assessment; PARTIAL is not a release pass.',
      'CI fixtures and implementation milestones do not prove successful execution against a live Paper account.',
      'Fees are excluded from current OPTION settlement preview calculations.',
      'Adjusted/non-standard OPTION deliverables remain subject to manual review.',
      'This gate is read-only and does not arm bots, disable the kill switch or enable broker order routing.',
      'Live Trading is outside the scope of this Paper certification.',
    ],
    brokerSideEffects: false as const,
    autoRemediation: false as const,
  };
}
