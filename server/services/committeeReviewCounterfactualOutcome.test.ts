import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCommitteeStockCounterfactualOutcome } from './committeeReviewCounterfactualOutcome.ts';
import type { CommitteeReviewSnapshot } from './committeeReviewJournal.ts';
import type { Candle } from '../../src/utils/trullasStrategy.ts';

const signalAt = Date.parse('2026-01-05T21:00:00.000Z');
const reviewAt = Date.parse('2026-01-06T10:00:00.000Z');
const exitAt = Date.parse('2026-01-07T21:00:00.000Z');
const observedAt = Date.parse('2026-01-10T21:00:00.000Z');
const digest = 'a'.repeat(64);

function review(disposition: 'APPROVE' | 'REDUCE' | 'REJECT' = 'REJECT'): CommitteeReviewSnapshot {
  const input = {
    reviewId: 'b'.repeat(64),
    assetClass: 'STOCK' as const,
    symbol: 'AAPL',
    createdAt: reviewAt,
    evidencePackId: 'pack-aapl-1',
    evidencePackSha256: digest,
    signalTimestamp: signalAt,
    signalDate: '2026-01-05',
    committeeDecision: 'ADVANCE_TO_JUDGE' as const,
    committeeAssessmentsReceived: 4,
    committeeReasons: [],
    governanceDisposition: disposition,
    judgeDisposition: disposition,
    judgeSummary: 'Committee review fixture.',
    judgeConfidence: 0.7,
    riskMultiplier: disposition === 'REJECT' ? 0 : 0.5,
    model: 'gemini-test',
    promptVersion: 'committee-v3',
    sourceRefs: ['source:0'],
    candidate: {
      assetClass: 'STOCK' as const,
      data: {
        direction: 'long' as const,
        signalTimestamp: signalAt,
        signalDate: '2026-01-05',
        entryReferencePrice: 100,
        stopPrice: 98,
        atr: 2,
        tp1Price: 104,
        tp2Price: 106,
      },
    },
  };
  const inputSha256 = 'c'.repeat(64);
  const snapshotBody = {
    ...input,
    schemaVersion: '1.0.0' as const,
    recordedAt: reviewAt + 1,
    inputSha256,
  };
  return {
    ...snapshotBody,
    snapshotSha256: 'd'.repeat(64),
  };
}

function candles(): Candle[] {
  return [
    // The pre-decision bar must be excluded even though it reaches the target.
    // It must sit before the Committee review time, otherwise it is tradable.
    {
      timestamp: reviewAt - 3_600_000,
      dateStr: '2026-01-06',
      open: 100,
      high: 120,
      low: 99,
      close: 115,
      volume: 1_000_000,
    },
    {
      timestamp: exitAt,
      dateStr: '2026-01-07',
      open: 100,
      high: 104.5,
      low: 99,
      close: 104,
      volume: 1_200_000,
    },
    {
      timestamp: exitAt + 86_400_000,
      dateStr: '2026-01-08',
      open: 104,
      high: 110,
      low: 103,
      close: 109,
      volume: 1_300_000,
    },
  ];
}

test('labels only on closed bars after the Committee review time and marks every simulated cohort counterfactual', () => {
  const result = buildCommitteeStockCounterfactualOutcome({
    review: review('REJECT'),
    candles: candles(),
    observedAt,
  });
  assert.ok(result);
  assert.equal(result.counterfactual, true);
  assert.equal(result.disposition, 'REJECT');
  assert.equal(result.reviewId, 'b'.repeat(64));
  assert.equal(result.signalTimestamp, signalAt);
  assert.equal(result.decisionTimestamp, reviewAt);
  assert.equal(result.realizedAt, exitAt);
  assert.equal(result.entryFillPrice, 100);
  assert.equal(result.exitPrice, 104);
  assert.equal(result.barsObserved, 1);
  assert.equal(result.policyVersion, 'X1_fixed_v1');
  assert.equal(result.dataSource, 'YAHOO_FINANCE_DAILY');
  assert.match(result.dataSha256, /^[a-f0-9]{64}$/);
  assert.equal(result.labelSource, 'COMMITTEE_STOCK_TRIPLE_BARRIER_COUNTERFACTUAL_V1');
  assert.ok(result.rNet > 1.8 && result.rNet < 2);
});

test('outcomes for APPROVE and REDUCE are also explicitly counterfactual without broker fills', () => {
  for (const disposition of ['APPROVE', 'REDUCE'] as const) {
    const result = buildCommitteeStockCounterfactualOutcome({
      review: review(disposition),
      candles: candles(),
      observedAt,
    });
    assert.ok(result);
    assert.equal(result.counterfactual, true);
    assert.equal(result.disposition, disposition);
  }
});

test('does not label incomplete, non-stock, stale, open, or not-yet-closed candidates', () => {
  const base = review();
  assert.equal(buildCommitteeStockCounterfactualOutcome({
    review: { ...base, governanceDisposition: 'INCOMPLETE', judgeDisposition: null, judgeSummary: null, judgeConfidence: null },
    candles: candles(),
    observedAt,
  }), null);
  assert.equal(buildCommitteeStockCounterfactualOutcome({
    review: { ...base, candidate: null },
    candles: candles(),
    observedAt,
  }), null);
  assert.equal(buildCommitteeStockCounterfactualOutcome({
    review: base,
    candles: candles(),
    observedAt: exitAt + 86_400_000 - 1,
  }), null);
  assert.equal(buildCommitteeStockCounterfactualOutcome({
    review: base,
    candles: [],
    observedAt,
  }), null);
});

test('outcome digest excludes future bars beyond the selected Triple-Barrier exit', () => {
  const baseCandles = candles();
  const extraFuture: Candle = {
    timestamp: exitAt + 2 * 86_400_000,
    dateStr: '2026-01-09',
    open: 109,
    high: 150,
    low: 108,
    close: 149,
    volume: 1_500_000,
  };
  const first = buildCommitteeStockCounterfactualOutcome({
    review: review(),
    candles: baseCandles,
    observedAt,
  });
  const second = buildCommitteeStockCounterfactualOutcome({
    review: review(),
    candles: [...baseCandles, extraFuture],
    observedAt,
  });
  assert.ok(first && second);
  assert.equal(first.realizedAt, second.realizedAt);
  assert.equal(first.dataSha256, second.dataSha256);
});
