import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryPredictionJournal, verifyPredictionJournal, type BotDecisionSnapshotInput, type StockBotDecisionOutcome } from './predictionJournal.ts';
import { labelStockBotDecisionCounterfactual } from './shadowDecisionOutcomeLabeller.ts';
import type { Candle } from '../../src/utils/trullasStrategy.ts';

const digest = 'a'.repeat(64);
const decisionAt = Date.parse('2026-01-05T21:00:00.000Z');
const exitAt = Date.parse('2026-01-06T21:00:00.000Z');
const observedAt = Date.parse('2026-02-01T21:00:00.000Z');

function decisionInput(disposition: 'APPROVE' | 'REJECT' = 'APPROVE'): BotDecisionSnapshotInput {
  return {
    decisionId: `decision-${disposition.toLowerCase()}`,
    botId: 'STOCK_BOT',
    assetClass: 'STOCK',
    runId: 'shadow-run-1',
    candidateId: `candidate-${disposition.toLowerCase()}`,
    strategyId: 'SERVER_STOCK_SHADOW_V3',
    symbol: 'AAPL',
    createdAt: decisionAt,
    decisionType: disposition === 'APPROVE' ? 'ENTRY_PROPOSAL' : 'ENTRY_BLOCKED',
    disposition,
    ...(disposition === 'APPROVE' ? { action: 'BUY' as const, quantity: 10 } : {}),
    candidateSha256: digest,
    outcomeContext: {
      schemaVersion: '1.0.0',
      assetClass: 'STOCK',
      signalTimestamp: decisionAt - 60_000,
      signalDate: '2026-01-05',
      direction: 'long',
      entryReferencePrice: 100,
      stopPrice: 98,
      atr: 2,
      policyVersion: 'X1_fixed_v1',
    },
    reasonCodes: [disposition === 'APPROVE' ? 'ENTRY_CANDIDATE' : 'GLOBAL_RISK_VETO'],
    sourceRefs: [`shadow-manifest:${digest}`],
    risk: {
      status: disposition === 'APPROVE' ? 'OK' : 'HALTED',
      allowNewEntries: disposition === 'APPROVE',
      equity: 100_000,
      reasons: [disposition === 'APPROVE' ? 'RISK_OK' : 'PORTFOLIO_RISK_BLOCKED'],
    },
    evidence: {
      strategyVersion: 'SERVER_STOCK_SHADOW_V3',
      capturedAt: new Date(decisionAt).toISOString(),
      inputDigest: digest,
      configDigest: digest,
      brokerSnapshotDigest: digest,
      marketDataDigest: digest,
      marketHealthDigest: digest,
    },
  };
}

function futureCandles(): Candle[] {
  return [
    {
      timestamp: decisionAt - 86_400_000,
      dateStr: '2026-01-04',
      open: 100,
      high: 120,
      low: 80,
      close: 115,
      volume: 1_000_000,
    },
    {
      timestamp: exitAt,
      dateStr: '2026-01-06',
      open: 100,
      high: 104.5,
      low: 99,
      close: 104,
      volume: 1_200_000,
    },
    {
      timestamp: exitAt + 86_400_000,
      dateStr: '2026-01-07',
      open: 104,
      high: 110,
      low: 103,
      close: 109,
      volume: 1_300_000,
    },
  ];
}

function persistedDecision(disposition: 'APPROVE' | 'REJECT' = 'APPROVE') {
  const journal = new InMemoryPredictionJournal(() => decisionAt + 1_000);
  return journal.recordBotDecision(decisionInput(disposition));
}

test('counterfactual labeller excludes pre-decision bars and persists a bounded X1 next-open outcome', () => {
  const decision = persistedDecision('APPROVE');
  const outcome = labelStockBotDecisionCounterfactual({
    decision,
    candles: futureCandles(),
    observedAt,
  });
  assert.ok(outcome);
  assert.equal(outcome.counterfactual, true);
  assert.equal(outcome.disposition, 'APPROVE');
  assert.equal(outcome.status, 'CLOSED');
  assert.equal(outcome.exitReason, 'tp1');
  assert.equal(outcome.entryFillPrice, 100);
  assert.equal(outcome.exitPrice, 104);
  assert.equal(outcome.signalTimestamp, decision.outcomeContext!.signalTimestamp);
  assert.equal(outcome.realizedAt, exitAt);
  assert.ok(outcome.realizedAt > decision.createdAt);
  assert.equal(outcome.barsObserved, 1);
  assert.ok(outcome.rNet > 1.8 && outcome.rNet < 2);
  assert.match(outcome.dataSha256, /^[a-f0-9]{64}$/);
});

test('labels rejected Shadow decisions contrafactually without converting them into predictions or broker fills', () => {
  const decision = persistedDecision('REJECT');
  const outcome = labelStockBotDecisionCounterfactual({
    decision,
    candles: futureCandles(),
    observedAt,
  });
  assert.ok(outcome);
  assert.equal(outcome.counterfactual, true);
  assert.equal(outcome.disposition, 'REJECT');
  assert.equal(outcome.outcome, 'POSITIVE');
  assert.equal(outcome.exitPrice, 104);
  assert.equal(outcome.dataSource, 'YAHOO_FINANCE_DAILY');
  assert.equal(outcome.labelSource, 'SHADOW_TRIPLE_BARRIER_COUNTERFACTUAL_V1');
});

test('does not label a daily candle until it is fully closed and never labels missing context', () => {
  const decision = persistedDecision();
  assert.equal(labelStockBotDecisionCounterfactual({
    decision,
    candles: futureCandles(),
    observedAt: exitAt + 86_400_000 - 1,
  }), null);
  const withoutContext = { ...decision, outcomeContext: undefined };
  assert.equal(labelStockBotDecisionCounterfactual({
    decision: withoutContext,
    candles: futureCandles(),
    observedAt,
  }), null);
  assert.equal(labelStockBotDecisionCounterfactual({
    decision,
    candles: [],
    observedAt,
  }), null);
});

test('counterfactual labels are append-only, idempotent and distinct from prediction calibration', () => {
  const journal = new InMemoryPredictionJournal(() => observedAt);
  const decision = journal.recordBotDecision(decisionInput('REJECT'));
  const outcome = labelStockBotDecisionCounterfactual({
    decision,
    candles: futureCandles(),
    observedAt,
  });
  assert.ok(outcome);
  const first = journal.labelBotDecisionOutcome(decision.decisionId, outcome);
  const replay = journal.labelBotDecisionOutcome(decision.decisionId, outcome);
  assert.deepEqual(replay, first);
  assert.equal(journal.listEvents().filter(event => event.eventType === 'BOT_DECISION_OUTCOME_RECORDED').length, 1);
  assert.equal(journal.listEvents().some(event => event.eventType === 'PREDICTION_RECORDED'), false);
  assert.equal(journal.getBotDecisionOutcome(decision.decisionId)?.counterfactual, true);
  assert.equal(journal.getOutcome(decision.decisionId), null);
  assert.equal(verifyPredictionJournal(journal.listEvents()).valid, true);
  const conflicting = {
    ...outcome,
    outcome: 'NEGATIVE',
    rGross: -1,
    rNet: -1.05,
  } as StockBotDecisionOutcome;
  assert.throws(() => journal.labelBotDecisionOutcome(decision.decisionId, conflicting),
    (error: any) => error.code === 'BOT_DECISION_OUTCOME_ALREADY_LABELED');
});

test('decision without a point-in-time outcome context cannot be assigned a retrospective label', () => {
  const journal = new InMemoryPredictionJournal(() => observedAt);
  const { outcomeContext: _context, ...input } = decisionInput();
  const decision = journal.recordBotDecision(input);
  const candidateWithContext = persistedDecision();
  const outcome = labelStockBotDecisionCounterfactual({
    decision: candidateWithContext,
    candles: futureCandles(),
    observedAt,
  });
  assert.ok(outcome);
  assert.throws(() => journal.labelBotDecisionOutcome(decision.decisionId, {
    ...outcome,
    decisionId: decision.decisionId,
    candidateId: decision.candidateId,
  } as StockBotDecisionOutcome), (error: any) => error.code === 'INVALID_BOT_DECISION_OUTCOME');
});
