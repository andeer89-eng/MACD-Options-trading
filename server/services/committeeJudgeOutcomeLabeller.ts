import { createHash } from 'node:crypto';
import type { Candle } from '../../src/utils/trullasStrategy.ts';
import type { CommitteeJudgeDecisionSnapshot, CommitteeJudgeDecisionOutcome } from './predictionJournal.ts';
import { labelStockCandidateTripleBarrier } from './tripleBarrierLabeller.ts';

const DAY_MS = 86_400_000;
/**
 * Price ratios produced by corporate actions, in both directions: a 3-for-2
 * split divides the price by 1.5, a 1-for-2 reverse split multiplies it by 2.
 * Ratios between 0.5 and 2 are where ordinary sessions also live, so those
 * factors are only accepted with corroboration (see below).
 */
const SPLIT_PRICE_RATIOS = [4 / 3, 1.25, 1.5, 2, 2.5, 3, 4, 5, 10, 20, 50, 100]
  .flatMap((factor) => [factor, 1 / factor]);
/** A split re-bases the whole series exactly, so the ratio has to match closely. */
const SPLIT_RATIO_TOLERANCE = 0.025;

function matchedSplitRatio(ratio: number): number | null {
  return SPLIT_PRICE_RATIOS.find((splitRatio) =>
    Math.abs(ratio / splitRatio - 1) <= SPLIT_RATIO_TOLERANCE) ?? null;
}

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
 * The ratio is matched against recognized split factors instead of a band, and a
 * factor in the range an ordinary session can reach (3:2, 4:3, 5:4 and their
 * reverses) is only accepted when the pre-decision bars are re-based the same
 * way: a split re-bases the whole adjusted history, while a normal -20% or -33%
 * session leaves the bars before the decision at the old level. `UNKNOWN` means
 * there is no basis to compare (no context price or no bar yet).
 */
export function counterfactualPriceBasis(params: {
  decision: CommitteeJudgeDecisionSnapshot;
  candles: Candle[];
}): 'MATCHES' | 'MISMATCH' | 'UNKNOWN' {
  const entry = params.decision.outcomeContext?.entryReferencePrice;
  if (!positive(entry)) return 'UNKNOWN';
  const usable = (Array.isArray(params.candles) ? params.candles : [])
    .map((candle) => ({ timestamp: Number(candle?.timestamp), close: Number(candle?.close) }))
    .filter((candle) => Number.isSafeInteger(candle.timestamp) && positive(candle.close));
  const firstClose = usable
    .filter((candle) => candle.timestamp > params.decision.createdAt)
    .sort((a, b) => a.timestamp - b.timestamp)[0]?.close;
  if (firstClose === undefined) return 'UNKNOWN';
  const splitRatio = matchedSplitRatio(firstClose / entry);
  if (splitRatio === null) return 'MATCHES';
  // A 2:1-or-larger re-basing (or its reverse) is beyond any plausible single
  // session, so the ratio alone is conclusive.
  if (splitRatio <= 0.5 || splitRatio >= 2) return 'MISMATCH';
  // Ambiguous factor: require the pre-decision bars to sit on the same basis.
  // Without such a bar there is nothing to corroborate, so the decision stays
  // labelable rather than being skipped on a guess.
  const previousClose = usable
    .filter((candle) => candle.timestamp <= params.decision.createdAt)
    .sort((a, b) => b.timestamp - a.timestamp)[0]?.close;
  if (previousClose === undefined) return 'MATCHES';
  return Math.abs((previousClose / entry) / splitRatio - 1) <= SPLIT_RATIO_TOLERANCE ? 'MISMATCH' : 'MATCHES';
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
