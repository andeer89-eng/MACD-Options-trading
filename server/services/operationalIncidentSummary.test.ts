import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOperationalIncidentSummary } from './operationalIncidentSummary.ts';

test('classifies active operational incidents by severity and supplies conservative recovery steps', () => {
  const report = buildOperationalIncidentSummary({
    asOf: new Date('2026-11-29T12:00:00.000Z'),
    alerts: [
      {
        alertId: 'position-variance-AAPL', type: 'POSITION_QUANTITY_VARIANCE',
        severity: 'WARNING', status: 'ACTIVE', title: 'Position mismatch',
        message: 'Broker and journal quantity differ.', source: 'POSITION_RECONCILIATION',
        occurrenceCount: 3, lastSeenAt: '2026-11-29T11:55:00.000Z',
        evidence: { symbol: 'AAPL', unexplainedQty: 10, apiKey: 'must-not-leak' },
      },
      {
        alertId: 'ledger-chain-1', type: 'LEDGER_CHAIN_INVALID',
        severity: 'CRITICAL', status: 'ACTIVE', title: 'Hash chain invalid',
        message: 'Event chain failed verification.', source: 'POSITION_RECONCILIATION',
        evidence: { clientOrderId: 'client-1', brokenAtSequence: 4 },
      },
      {
        alertId: 'option-follow-up', type: 'OPTION_LIFECYCLE_ACCOUNTING_FOLLOW_UP',
        severity: 'WARNING', status: 'ACTIVE', title: 'Option lifecycle follow-up',
        message: 'Review OCC evidence.', source: 'POSITION_RECONCILIATION',
      },
      {
        alertId: 'resolved-worker', type: 'RECONCILIATION_WORKER_FAILURE',
        severity: 'CRITICAL', status: 'RESOLVED', title: 'Old worker failure',
        message: 'Previously failed.', source: 'EXECUTION_RECONCILIATION_WORKER',
      },
    ],
    worker: { running: false, intervalMs: 60_000, lastRun: null },
    latestPersistedRun: { runId: 'persisted-run-1', status: 'completed', completedAt: '2026-11-29T11:58:00.000Z' },
  });

  assert.equal(report.mode, 'PAPER');
  assert.equal(report.healthStatus, 'CRITICAL');
  assert.deepEqual(report.summary, {
    activeCount: 3, criticalCount: 1, warningCount: 2, infoCount: 0, resolvedCount: 1,
  });
  assert.equal(report.incidents[0].alertId, 'ledger-chain-1');
  assert.equal(report.incidents[0].mode, 'STOP_AND_ESCALATE');
  assert.equal(report.incidents[0].recoveryEndpoint, null);
  assert.match(report.incidents[0].nextStep, /Do not rewrite or backfill/);
  const position = report.incidents.find(item => item.alertId === 'position-variance-AAPL')!;
  assert.equal(position.recoveryEndpoint, '/api/alpaca/reconciliation/positions');
  assert.equal(position.evidence.symbol, 'AAPL');
  assert.equal('apiKey' in position.evidence, false);
  const lifecycle = report.incidents.find(item => item.alertId === 'option-follow-up')!;
  assert.equal(lifecycle.recoveryEndpoint, '/api/alpaca/option-lifecycle/reconciliation');
  assert.equal(report.incidents.at(-1)?.status, 'RESOLVED');
  assert.equal(report.worker.latestRunSource, 'PERSISTED_LEDGER');
  assert.equal(report.worker.latestRun.runId, 'persisted-run-1');
  assert.equal(report.recoveryIsAdvisory, true);
  assert.equal(report.autoRemediation, false);
  assert.equal(report.brokerSideEffects, false);
});

test('prefers newer process-local worker run but preserves persisted worker history after restart', () => {
  const oldPersisted = { runId: 'persisted-old', completedAt: '2026-11-29T10:00:00.000Z' };
  const currentProcess = { runId: 'process-new', completedAt: '2026-11-29T11:00:00.000Z' };
  const report = buildOperationalIncidentSummary({
    alerts: [],
    worker: { running: true, intervalMs: 30_000, lastRun: currentProcess },
    latestPersistedRun: oldPersisted,
  });
  assert.equal(report.healthStatus, 'HEALTHY');
  assert.equal(report.worker.running, true);
  assert.equal(report.worker.latestRunSource, 'PROCESS_MEMORY');
  assert.equal(report.worker.latestRun.runId, 'process-new');
  const afterRestart = buildOperationalIncidentSummary({
    alerts: [],
    worker: { running: false, intervalMs: 30_000, lastRun: null },
    latestPersistedRun: oldPersisted,
  });
  assert.equal(afterRestart.worker.latestRunSource, 'PERSISTED_LEDGER');
  assert.equal(afterRestart.worker.latestRun.runId, 'persisted-old');
});

test('returns a healthy, non-remediating report when no operational alerts exist', () => {
  const report = buildOperationalIncidentSummary({ alerts: [] });
  assert.equal(report.healthStatus, 'HEALTHY');
  assert.deepEqual(report.summary, {
    activeCount: 0, criticalCount: 0, warningCount: 0, infoCount: 0, resolvedCount: 0,
  });
  assert.deepEqual(report.incidents, []);
  assert.equal(report.worker.latestRunSource, 'NONE');
  assert.equal(report.autoRemediation, false);
});
