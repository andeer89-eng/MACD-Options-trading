import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateOptionCounterfactualOutcomes,
  evaluateStockCommitteeAblation,
  labelStockCandidateTripleBarrier,
  type StockTripleBarrierCandidateInput,
} from './tripleBarrierLabeller.ts';
import type { Candle } from '../../src/utils/trullasStrategy.ts';

function makeCandlesFromPath(
  closes: number[],
  startMs = Date.parse('2026-01-05T21:00:00.000Z'),
  spread = 0.6,
): Candle[] {
  return closes.map((close, idx) => {
    const prev = idx === 0 ? close : closes[idx - 1];
    const open = Number(prev.toFixed(2));
    const ts = startMs + idx * 86_400_000;
    return {
      timestamp: ts,
      dateStr: new Date(ts).toISOString().slice(0, 10),
      open,
      high: Number((Math.max(open, close) + spread).toFixed(2)),
      low: Number((Math.min(open, close) - spread).toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 1_000_000,
    };
  });
}

test('labelStockCandidateTripleBarrier labels +2R TP, -1R SL, and counterfactual REJECT without selection bias', () => {
  const signalTs = Date.parse('2026-01-05T21:00:00.000Z');
  // Forward path rallies smoothly from 100 -> 108 (hits +2R=104 quickly)
  const bullCandles = makeCandlesFromPath(
    [100, 101, 103, 106, 107, 108],
    signalTs,
    0.2,
  );
  const approveWin: StockTripleBarrierCandidateInput = {
    candidateId: 'cand-win',
    assetClass: 'STOCK',
    symbol: 'AAPL',
    signalTimestamp: signalTs,
    signalDate: '2026-01-05',
    direction: 'long',
    entryReferencePrice: 100,
    stopPrice: 98, // risk = 2, +2R = 104
    atr: 2,
    disposition: 'APPROVE',
  };

  // Forward path drops immediately to 97 (hits -1R=98)
  const bearCandles = makeCandlesFromPath(
    [100, 99.5, 97.5, 96, 95, 94],
    signalTs,
    0.3,
  );
  const rejectAvoidedLoss: StockTripleBarrierCandidateInput = {
    candidateId: 'cand-rejected-loss',
    assetClass: 'STOCK',
    symbol: 'NVDA',
    signalTimestamp: signalTs,
    signalDate: '2026-01-05',
    direction: 'long',
    entryReferencePrice: 100,
    stopPrice: 98,
    atr: 2,
    disposition: 'REJECT',
  };

  const winOutcome = labelStockCandidateTripleBarrier(approveWin, bullCandles);
  const rejOutcome = labelStockCandidateTripleBarrier(rejectAvoidedLoss, bearCandles);

  assert.equal(winOutcome.status, 'CLOSED');
  assert.equal(winOutcome.outcomeClass, 'POSITIVE');
  assert.equal(winOutcome.counterfactual, false);
  assert.ok(winOutcome.rNet !== null && winOutcome.rNet > 1.8 && winOutcome.rNet < 2.0); // net of 10 bps cost

  assert.equal(rejOutcome.status, 'CLOSED');
  assert.equal(rejOutcome.outcomeClass, 'NEGATIVE');
  assert.equal(rejOutcome.counterfactual, true);
  assert.ok(rejOutcome.rNet !== null && rejOutcome.rNet < -1.0);
});

test('evaluateStockCommitteeAblation computes VALUE_ADDED once both buckets have >= 10 closed samples', () => {
  const signalTs = Date.parse('2026-01-05T21:00:00.000Z');
  const winCandles = makeCandlesFromPath(
    Array.from({ length: 22 }, (_, i) => 100 + i * 0.6),
    signalTs,
    0.15,
  );
  const loseCandles = makeCandlesFromPath(
    Array.from({ length: 22 }, (_, i) => 100 - i * 0.6),
    signalTs,
    0.15,
  );

  const candidates: StockTripleBarrierCandidateInput[] = [];
  for (let i = 0; i < 12; i++) {
    candidates.push({
      candidateId: `app-${i}`,
      assetClass: 'STOCK',
      symbol: 'WIN',
      signalTimestamp: signalTs,
      signalDate: '2026-01-05',
      direction: 'long',
      entryReferencePrice: 100,
      stopPrice: 98,
      atr: 2,
      disposition: 'APPROVE',
    });
    candidates.push({
      candidateId: `rej-${i}`,
      assetClass: 'STOCK',
      symbol: 'LOSE',
      signalTimestamp: signalTs,
      signalDate: '2026-01-05',
      direction: 'long',
      entryReferencePrice: 100,
      stopPrice: 98,
      atr: 2,
      disposition: 'REJECT',
    });
  }

  const report = evaluateStockCommitteeAblation({
    candidates,
    candlesBySymbol: { WIN: winCandles, LOSE: loseCandles },
  });

  assert.equal(report.significanceStatus, 'VALUE_ADDED');
  assert.equal(report.committeeAccepted.closedCount, 12);
  assert.equal(report.committeeRejectedCounterfactual.closedCount, 12);
  assert.equal(report.rejectedPreventedLossCount, 12);
  assert.equal(report.rejectedFalseNegativeCount, 0);
  assert.ok(report.incrementalExpectancyDeltaR !== null && report.incrementalExpectancyDeltaR > 0);
  assert.ok(report.rejectionFilterEdgeR !== null && report.rejectionFilterEdgeR > 2.5);
});

test('evaluateOptionCounterfactualOutcomes enforces strict OPTION contract P&L and never uses underlying proxy', () => {
  const summary = evaluateOptionCounterfactualOutcomes([
    {
      candidateId: 'opt-1',
      assetClass: 'OPTION',
      symbol: 'AAPL',
      contractId: 'AAPL260619P00200000',
      signalTimestamp: Date.parse('2026-05-01T15:00:00.000Z'),
      signalDate: '2026-05-01',
      disposition: 'REJECT',
      entryPremium: 4.0,
      exitValue: 1.5,
      contractReturnPct: -62.5,
      lifecycleStatus: 'CLOSED',
    },
  ]);

  assert.equal(summary.underlyingSubstitutionBlocked, true);
  assert.equal(summary.closedContracts, 1);
  assert.equal(summary.rejectedContractCount, 1);
  assert.equal(summary.rejectedMeanContractReturnPct, -62.5);
  assert.equal(summary.outcomes[0].counterfactual, true);
});
