import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePaperProductionReleaseGate, type PaperReleaseGateInput } from './paperProductionReleaseGate.ts';

function completeInputs(): PaperReleaseGateInput {
  return {
    assessedAt: new Date('2026-11-29T12:00:00.000Z'),
    broker: {
      configured: true, mode: 'PAPER', paperViolation: false,
      fetchedAt: '2026-11-29T11:59:00.000Z', accountAvailable: true,
      orderHistoryComplete: true, portfolioHistoryComplete: true,
      fillHistoryComplete: true, optionLifecycleHistoryComplete: true,
    },
    deployment: { botExecutionEnabled: false, killSwitchEnabled: false },
    ownerControl: {
      stockBotEnabled: false, optionBotEnabled: false, killSwitchEnabled: false, version: 4,
    },
    risk: {
      allowNewEntries: true, status: 'OK' as const, reasons: [],
      evaluatedAt: '2026-11-29T11:59:00.000Z',
    },
    ledger: {
      configured: true,
      latestIntegrityAudit: {
        auditId: 'integrity-1', status: 'completed', coverageComplete: true,
        integrityStatus: 'CLEAN', exceptionCount: 0, scanned: 10,
      },
      latestCoverageAudit: {
        auditId: 'coverage-1', status: 'completed', coverageComplete: true,
        findingsCount: 0, brokerMissingClientOrderId: 0,
      },
      latestReconciliationRun: { runId: 'run-1', status: 'completed' },
    },
    operations: {
      activeAlerts: [],
      workerConfigured: true, workerRunning: false, workerHistoryAvailable: true,
      latestWorkerRun: { runId: 'run-1', status: 'completed' },
    },
  };
}

test('release assessment keeps fixture-backed and unverified live gates partial or blocked', () => {
  const report = evaluatePaperProductionReleaseGate(completeInputs());
  assert.equal(report.mode, 'PAPER');
  assert.equal(report.releaseReady, false);
  assert.equal(report.certificationStatus, 'NOT_CERTIFIED');
  assert.deepEqual(report.summary, {
    total: 9, pass: 1, partial: 6, blocked: 2, fail: 0,
  });
  const safety = report.gates.find(gate => gate.id === 'SAFETY')!;
  assert.equal(safety.status, 'PASS');
  const marketData = report.gates.find(gate => gate.id === 'MARKET_DATA')!;
  assert.equal(marketData.status, 'BLOCKED');
  const backtesting = report.gates.find(gate => gate.id === 'BACKTESTING')!;
  assert.equal(backtesting.status, 'PARTIAL');
  const paper = report.gates.find(gate => gate.id === 'PAPER_RELEASE')!;
  assert.equal(paper.status, 'BLOCKED');
  assert.ok(paper.requiredActions.some(action => action.includes('explicit authorization')));
  assert.equal(report.brokerSideEffects, false);
  assert.equal(report.autoRemediation, false);
});

test('release assessment blocks implicit default control state that has not been persisted', () => {
  const input = completeInputs();
  input.ownerControl!.version = 0;
  const report = evaluatePaperProductionReleaseGate(input);
  assert.equal(report.gates.find(gate => gate.id === 'SAFETY')?.status, 'BLOCKED');
});

test('release assessment fails safety when either bot is armed or execution master gate is enabled', () => {
  const armed = completeInputs();
  armed.deployment.botExecutionEnabled = true;
  armed.ownerControl!.optionBotEnabled = true;
  const report = evaluatePaperProductionReleaseGate(armed);
  assert.equal(report.gates.find(gate => gate.id === 'SAFETY')?.status, 'FAIL');
  assert.equal(report.releaseReady, false);
});

test('release assessment blocks when broker histories or current risk are incomplete', () => {
  const incomplete = completeInputs();
  incomplete.broker.optionLifecycleHistoryComplete = false;
  incomplete.risk = {
    allowNewEntries: false, status: 'DATA_INVALID', reasons: ['STALE_BROKER_OVERVIEW'],
    evaluatedAt: '2026-11-29T11:59:00.000Z',
  };
  const report = evaluatePaperProductionReleaseGate(incomplete);
  assert.equal(report.gates.find(gate => gate.id === 'RISK')?.status, 'BLOCKED');
  assert.equal(report.gates.find(gate => gate.id === 'EXECUTION')?.status, 'BLOCKED');
  assert.equal(report.gates.find(gate => gate.id === 'ACCOUNTING')?.status, 'BLOCKED');
});

test('release assessment fails closed on critical operational incidents', () => {
  const input = completeInputs();
  input.operations.activeAlerts = [{
    alertId: 'broken-chain', type: 'LEDGER_CHAIN_INVALID',
    severity: 'CRITICAL', status: 'ACTIVE',
  }];
  const report = evaluatePaperProductionReleaseGate(input);
  assert.equal(report.gates.find(gate => gate.id === 'OPERATIONS')?.status, 'FAIL');
});

test('a two-person Paper smoke manifest is not a release pass while any other gate is partial or blocked', () => {
  const input = completeInputs();
  input.paperSmokeTest = {
    status: 'PASS',
    mode: 'PAPER',
    accountFingerprint: 'a'.repeat(32),
    completedAt: '2026-11-29T11:00:00.000Z',
    evidenceDigest: 'b'.repeat(64),
    testCases: [
      'PAPER_PREFLIGHT_AND_ACCOUNT_IDENTITY',
      'STOCK_ORDER_INTENT_SUBMIT_AND_FILL_RECONCILIATION',
      'OPTION_SHORT_PUT_ORDER_INTENT_AND_OPRA_QUOTE_GUARD',
      'PARTIAL_FILL_AND_CANCEL_RECONCILIATION',
      'TIMEOUT_IDEMPOTENCY_AND_RECOVERY',
      'POSITION_AND_CASH_RECONCILIATION',
      'OPTION_LIFECYCLE_RECONCILIATION',
      'KILL_SWITCH_AND_DISARM_VERIFICATION',
    ],
    operatorId: 'operator-1',
    reviewerId: 'reviewer-2',
  };
  const report = evaluatePaperProductionReleaseGate(input);
  assert.equal(report.gates.find(gate => gate.id === 'PAPER_RELEASE')?.status, 'PARTIAL');
  assert.equal(report.releaseReady, false);
  assert.equal(report.certificationStatus, 'NOT_CERTIFIED');
});
