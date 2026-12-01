import { createHash } from 'node:crypto';
import type { Candle } from '../../src/utils/trullasStrategy.ts';
import {
  labelStockCandidateTripleBarrier,
  type TripleBarrierLabeledOutcome,
} from './tripleBarrierLabeller.ts';
import type {
  CommitteeReviewSnapshot,
  CommitteeReviewCounterfactualOutcomeInput,
} from './committeeReviewJournal.ts';

const DAY_MS = 86_400_000;

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function validCandle(candle: Candle, observedAt: number, afterTimestamp: number): boolean {
  const timestamp = Number(candle?.timestamp);
  const open = Number(candle?.open);
  const high = Number(candle?.high);
  const low = Number(candle?.low);
  const close = Number(candle?.close);
  return Number.isSafeInteger(timestamp) &&
    timestamp > afterTimestamp &&
    timestamp + DAY_MS <= observedAt &&
    [open, high, low, close].every(finitePositive) &&
    high >= Math.max(open, close, low) &&
    low <= Math.min(open, close, high);
}

export function buildCommitteeStockCounterfactualOutcome(params: {
  review: CommitteeReviewSnapshot;
  candles: Candle[];
  observedAt?: number;
}): CommitteeReviewCounterfactualOutcomeInput | null {
  const { review } = params;
  const observedAt = params.observedAt ?? Date.now();
  if (!Number.isSafeInteger(observedAt) ||
      observedAt <= review.createdAt ||
      review.assetClass !== 'STOCK' ||
      review.governanceDisposition === 'INCOMPLETE' ||
      !review.candidate || review.candidate.assetClass !== 'STOCK') return null;

  const candidate = review.candidate.data;
  const afterTimestamp = Math.max(review.signalTimestamp, review.createdAt);
  const forwardCandles = (Array.isArray(params.candles) ? params.candles : [])
    .filter((candle) => validCandle(candle, observedAt, afterTimestamp))
    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));

  if (forwardCandles.length === 0) return null;

  const labeled = labelStockCandidateTripleBarrier({
    candidateId: review.reviewId,
    assetClass: 'STOCK',
    symbol: review.symbol,
    signalTimestamp: candidate.signalTimestamp,
    signalDate: candidate.signalDate,
    decisionTimestamp: review.createdAt,
    direction: candidate.direction,
    entryReferencePrice: candidate.entryReferencePrice,
    stopPrice: candidate.stopPrice,
    atr: candidate.atr,
    ...(candidate.tp1Price !== undefined ? { tp1Price: candidate.tp1Price } : {}),
    ...(candidate.tp2Price !== undefined ? { tp2Price: candidate.tp2Price } : {}),
    ...(candidate.confluenceScore !== undefined ? { confluenceScore: candidate.confluenceScore } : {}),
    ...(candidate.ml4tScore !== undefined ? { ml4tScore: candidate.ml4tScore } : {}),
    ...(candidate.macroSafety !== undefined ? { macroSafety: candidate.macroSafety } : {}),
    disposition: review.governanceDisposition,
    ...(review.judgeConfidence !== null ? { confidence: review.judgeConfidence } : {}),
    sourceLabel: 'PERSISTED_COMMITTEE_REVIEW_JOURNAL',
  }, forwardCandles);

  if (labeled.status !== 'CLOSED' ||
      !Number.isSafeInteger(labeled.exitTimestamp) ||
      !labeled.exitTimestamp ||
      labeled.exitTimestamp <= afterTimestamp ||
      labeled.exitTimestamp > observedAt ||
      !finitePositive(labeled.entryFillPrice) ||
      !finitePositive(labeled.exitPrice) ||
      labeled.rGross === null || labeled.costR === null || labeled.rNet === null ||
      labeled.mfeR === null || labeled.maeR === null ||
      !Number.isSafeInteger(labeled.barsHeld) || labeled.barsHeld < 1) return null;

  const usedCandles = forwardCandles.filter((candle) =>
    Number(candle.timestamp) <= labeled.exitTimestamp!);
  if (usedCandles.length < labeled.barsHeld || usedCandles.length === 0 || usedCandles.length > 1000) {
    return null;
  }

  return {
    reviewId: review.reviewId,
    assetClass: 'STOCK',
    symbol: review.symbol,
    candidateId: review.reviewId,
    counterfactual: true,
    disposition: review.governanceDisposition,
    status: 'CLOSED',
    outcomeClass: labeled.outcomeClass as 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE',
    signalTimestamp: candidate.signalTimestamp,
    decisionTimestamp: review.createdAt,
    realizedAt: labeled.exitTimestamp,
    observedAt,
    entryFillPrice: labeled.entryFillPrice,
    exitPrice: labeled.exitPrice,
    exitReason: labeled.exitReason,
    barsHeld: labeled.barsHeld,
    rGross: labeled.rGross,
    costR: labeled.costR,
    rNet: labeled.rNet,
    mfeR: labeled.mfeR,
    maeR: labeled.maeR,
    policyVersion: 'X1_fixed_v1',
    dataSource: 'YAHOO_FINANCE_DAILY',
    dataSha256: sha256({
      provider: 'YAHOO_FINANCE_DAILY',
      symbol: review.symbol,
      reviewId: review.reviewId,
      reviewCreatedAt: review.createdAt,
      bars: usedCandles.map((candle) => [
        Number(candle.timestamp),
        Number(candle.open),
        Number(candle.high),
        Number(candle.low),
        Number(candle.close),
        Number.isFinite(Number(candle.volume)) ? Number(candle.volume) : 0,
      ]),
    }),
    barsObserved: usedCandles.length,
    labelSource: 'COMMITTEE_STOCK_TRIPLE_BARRIER_COUNTERFACTUAL_V1',
  };
}
