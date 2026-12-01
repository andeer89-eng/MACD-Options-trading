import { createHash } from 'node:crypto';
import type { Candle } from '../../src/utils/trullasStrategy.ts';
import type { CommitteeJudgeDecisionSnapshot, CommitteeJudgeDecisionOutcome } from './predictionJournal.ts';
import { labelStockCandidateTripleBarrier } from './tripleBarrierLabeller.ts';

const DAY_MS = 86_400_000;
const PRICE_BASIS_TOLERANCE = 0.35;

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Guards the counterfactual against a price-basis change between the decision
 * snapshot and the daily series used for the barriers. Yahoo daily closes are
 * split-adjusted to the current basis while `entryReferencePrice`/`stopPrice`
 * were captured at decision time, so a split would otherwise compare the
 * barriers and the bars on two different price scales and fabricate an exit.
 * `UNKNOWN` means there is no basis to compare (no context price or no bar yet).
 */
export function counterfactualPriceBasis(params: {
  decision: CommitteeJudgeDecisionSnapshot;
  candles: Candle[];
}): 'MATCHES' | 'MISMATCH' | 'UNKNOWN' {
  const entry = params.decision.outcomeContext?.entryReferencePrice;
  if (!positive(entry)) return 'UNKNOWN';
  const firstClose = (Array.isArray(params.candles) ? params.candles : [])
    .filter((candle) => {
      const timestamp = Number(candle?.timestamp);
      const close = Number(candle?.close);
      return Number.isSafeInteger(timestamp) && timestamp > params.decision.createdAt && positive(close);
    })
    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
    .map((candle) => Number(candle.close))[0];
  if (firstClose === undefined) return 'UNKNOWN';
  return Math.abs(firstClose / entry - 1) <= PRICE_BASIS_TOLERANCE ? 'MATCHES' : 'MISMATCH';
}

/**
 * Labels a matured STOCK Committee/Judge decision using only fully closed
 * daily candles after the persisted Committee/Judge decision timestamp.
 *
 * Committee VETO maps to a counterfactual REJECT; otherwise the explicit
 * Independent Judge disposition (APPROVE/REDUCE/REJECT) is retained.
 * This is not a broker fill, forecast probability, or execution-ledger event.
 */
export function labelCommitteeJudgeCounterfactual(params: {
  decision: CommitteeJudgeDecisionSnapshot;
  candles: Candle[];
  observedAt?: number;
}): CommitteeJudgeDecisionOutcome | null {
  const { decision } = params;
  const context = decision.outcomeContext;
  const observedAt = params.observedAt ?? Date.now();
  if (!context || decision.assetClass !== 'STOCK' || context.assetClass !== 'STOCK' ||
      !Number.isSafeInteger(observedAt) || observedAt <= decision.createdAt ||
      !positive(context.entryReferencePrice) || !positive(context.stopPrice) ||
      !positive(context.atr)) return null;

  const unique = new Set<number>();
  const candles = (Array.isArray(params.candles) ? params.candles : [])
    .filter(candle => {
      const timestamp = Number(candle?.timestamp);
      const open = Number(candle?.open);
      const high = Number(candle?.high);
      const low = Number(candle?.low);
      const close = Number(candle?.close);
      if (!Number.isSafeInteger(timestamp) || timestamp <= decision.createdAt ||
          timestamp + DAY_MS > observedAt || unique.has(timestamp) ||
          ![open, high, low, close].every(positive) ||
          high < Math.max(open, close, low) || low > Math.min(open, close, high)) return false;
      unique.add(timestamp);
      return true;
    })
    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
    .map(candle => ({
      timestamp: Number(candle.timestamp),
      dateStr: String(candle.dateStr || new Date(Number(candle.timestamp)).toISOString().slice(0, 10)),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number.isFinite(Number(candle.volume)) ? Number(candle.volume) : 0,
    }));
  if (candles.length === 0) return null;

  const effectiveDisposition = decision.committeeDecision === 'VETO'
    ? 'REJECT'
    : decision.judge?.disposition;
  if (!effectiveDisposition) return null;

  const labeled = labelStockCandidateTripleBarrier({
    candidateId: decision.candidateId,
    assetClass: 'STOCK',
    symbol: decision.symbol,
    signalTimestamp: decision.createdAt,
    signalDate: context.signalDate,
    direction: context.direction,
    entryReferencePrice: context.entryReferencePrice,
    stopPrice: context.stopPrice,
    atr: context.atr,
    disposition: effectiveDisposition,
    sourceLabel: 'COMMITTEE_JUDGE_COUNTERFACTUAL',
  }, candles);

  if (labeled.status !== 'CLOSED' || !labeled.exitTimestamp ||
      !positive(labeled.entryFillPrice) || !positive(labeled.exitPrice) ||
      labeled.rGross === null || labeled.costR === null || labeled.rNet === null ||
      labeled.mfeR === null || labeled.maeR === null ||
      !Number.isSafeInteger(labeled.barsHeld) || labeled.barsHeld < 1 ||
      labeled.exitTimestamp <= decision.createdAt || labeled.exitTimestamp > observedAt) return null;

  const consumedCandles = candles.filter(candle => candle.timestamp <= labeled.exitTimestamp!);
  if (consumedCandles.length < labeled.barsHeld || consumedCandles.length === 0) return null;

  return {
    schemaVersion: '1.0.0',
    decisionId: decision.decisionId,
    candidateId: decision.candidateId,
    assetClass: 'STOCK',
    symbol: decision.symbol,
    counterfactual: true,
    committeeDecision: decision.committeeDecision,
    judgeDisposition: decision.judge?.disposition ?? null,
    effectiveDisposition,
    direction: context.direction,
    status: 'CLOSED',
    outcome: labeled.outcomeClass as CommitteeJudgeDecisionOutcome['outcome'],
    signalTimestamp: context.signalTimestamp,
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
    policyVersion: context.policyVersion,
    dataSource: 'YAHOO_FINANCE_DAILY',
    dataSha256: digest({
      provider: 'YAHOO_FINANCE_DAILY',
      symbol: decision.symbol,
      decisionId: decision.decisionId,
      decisionCreatedAt: decision.createdAt,
      bars: consumedCandles.map(candle => [
        candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume,
      ]),
    }),
    barsObserved: consumedCandles.length,
    labelSource: 'COMMITTEE_JUDGE_TRIPLE_BARRIER_COUNTERFACTUAL_V1',
  };
}
