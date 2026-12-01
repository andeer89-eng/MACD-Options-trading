import { createHash } from 'node:crypto';
import type { Candle } from '../../src/utils/trullasStrategy.ts';
import type { BotDecisionSnapshot, StockBotDecisionOutcome } from './predictionJournal.ts';
import { labelStockCandidateTripleBarrier } from './tripleBarrierLabeller.ts';

const DAY_MS = 86_400_000;

function canonicalDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Builds an immutable, counterfactual STOCK label from later CLOSED daily bars.
 *
 * The hypothetical entry uses the existing X1_fixed_v1 next-open fill policy.
 * This is a research simulation, not an Alpaca fill and never enters execution
 * accounting. Bars at or before the persisted decision time are excluded.
 */
export function labelStockBotDecisionCounterfactual(params: {
  decision: BotDecisionSnapshot;
  candles: Candle[];
  observedAt?: number;
}): StockBotDecisionOutcome | null {
  const { decision } = params;
  const observedAt = params.observedAt ?? Date.now();
  const context = decision.outcomeContext;
  if (!context || context.assetClass !== 'STOCK' || decision.assetClass !== 'STOCK' ||
      decision.botId !== 'STOCK_BOT' || !Number.isSafeInteger(observedAt) ||
      observedAt <= decision.createdAt ||
      !isFinitePositive(context.entryReferencePrice) ||
      !isFinitePositive(context.stopPrice) ||
      !isFinitePositive(context.atr)) return null;

  const seen = new Set<number>();
  const forwardCandles = (Array.isArray(params.candles) ? params.candles : [])
    .filter((candle) => {
      const timestamp = Number(candle?.timestamp);
      const open = Number(candle?.open);
      const high = Number(candle?.high);
      const low = Number(candle?.low);
      const close = Number(candle?.close);
      if (!Number.isSafeInteger(timestamp) || timestamp <= decision.createdAt ||
          timestamp + DAY_MS > observedAt || seen.has(timestamp) ||
          ![open, high, low, close].every(isFinitePositive) ||
          high < Math.max(open, close, low) || low > Math.min(open, close, high)) return false;
      seen.add(timestamp);
      return true;
    })
    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
    .map((candle) => ({
      timestamp: Number(candle.timestamp),
      dateStr: String(candle.dateStr || new Date(Number(candle.timestamp)).toISOString().slice(0, 10)),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number.isFinite(Number(candle.volume)) ? Number(candle.volume) : 0,
    }));

  if (forwardCandles.length === 0) return null;

  // Using createdAt (not merely the candle timestamp) prevents a bar that
  // arrived between the signal and the actual Shadow decision from leaking in.
  const labeled = labelStockCandidateTripleBarrier({
    candidateId: decision.candidateId,
    assetClass: 'STOCK',
    symbol: decision.symbol,
    signalTimestamp: decision.createdAt,
    signalDate: context.signalDate,
    direction: 'long',
    entryReferencePrice: context.entryReferencePrice,
    stopPrice: context.stopPrice,
    atr: context.atr,
    disposition: decision.disposition,
    sourceLabel: 'SHADOW_BOT_DECISION_COUNTERFACTUAL',
  }, forwardCandles);

  if (labeled.status !== 'CLOSED' || !labeled.exitTimestamp ||
      !isFinitePositive(labeled.entryFillPrice) || !isFinitePositive(labeled.exitPrice) ||
      labeled.rGross === null || labeled.costR === null || labeled.rNet === null ||
      labeled.mfeR === null || labeled.maeR === null ||
      !Number.isSafeInteger(labeled.barsHeld) || labeled.barsHeld < 1 ||
      labeled.exitTimestamp <= decision.createdAt || labeled.exitTimestamp > observedAt) {
    return null;
  }

  const usedCandles = forwardCandles.filter((candle) => candle.timestamp <= labeled.exitTimestamp!);
  if (usedCandles.length < labeled.barsHeld || usedCandles.length === 0) return null;

  return {
    schemaVersion: '1.0.0',
    decisionId: decision.decisionId,
    candidateId: decision.candidateId,
    assetClass: 'STOCK',
    symbol: decision.symbol,
    counterfactual: true,
    disposition: decision.disposition,
    status: 'CLOSED',
    outcome: labeled.outcomeClass as StockBotDecisionOutcome['outcome'],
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
    dataSha256: canonicalDigest({
      provider: 'YAHOO_FINANCE_DAILY',
      symbol: decision.symbol,
      decisionId: decision.decisionId,
      decisionCreatedAt: decision.createdAt,
      bars: usedCandles.map((candle) => [
        candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume,
      ]),
    }),
    barsObserved: usedCandles.length,
    labelSource: 'SHADOW_TRIPLE_BARRIER_COUNTERFACTUAL_V1',
  };
}
