import { OPTIONS_COMMISSION_PER_CONTRACT_MAX } from './optionsCommissionPolicy.ts';

/**
 * Deterministic OPTION replay fill model.
 *
 * Fills are derived from executable quote sides only:
 * - opening a long leg lifts the ask, opening a short leg hits the bid;
 * - closing a long leg hits the bid, closing a short leg lifts the ask.
 *
 * Historical OHLC bars are never used as a fill price: an option bar close is
 * not an executable NBBO quote. When the stored evidence is indicative,
 * stale, crossed, too wide or too thin, the replay returns INELIGIBLE instead
 * of guessing a fill.
 */

export const OPTIONS_REPLAY_SCHEMA_VERSION = '1.0.0' as const;

const OPTIONS_REPLAY_DEFAULT_COMMISSION_PER_CONTRACT = 0.65;
const OPTIONS_REPLAY_DEFAULT_SLIPPAGE_PER_SHARE = 0.01;
const OPTIONS_REPLAY_DEFAULT_MAX_SPREAD_PERCENT = 12;
const OPTIONS_REPLAY_DEFAULT_MAX_QUOTE_AGE_MS = 90_000;

export type OptionsReplayEntrySide = 'BUY' | 'SELL';
export type OptionsReplayQuoteFeed = 'opra' | 'indicative';
export type OptionsReplayQuoteStatus = 'FRESH' | 'STALE' | 'INVALID' | 'MISSING';
export type OptionsReplayStatus = 'FILLED' | 'INELIGIBLE';

export type OptionsReplayIneligibilityReason =
  | 'INVALID_CONTRACTS'
  | 'INVALID_MULTIPLIER'
  | 'INVALID_COMMISSION'
  | 'INVALID_SLIPPAGE'
  | 'INVALID_SPREAD_LIMIT'
  | 'INVALID_QUOTE_AGE_LIMIT'
  | 'ENTRY_NOT_BEFORE_EXIT'
  | 'FEED_NOT_OPRA'
  | 'QUOTE_NOT_FRESH'
  | 'QUOTE_AGE_UNKNOWN'
  | 'QUOTE_TOO_STALE'
  | 'QUOTE_PRICE_INVALID'
  | 'CROSSED_QUOTE'
  | 'SPREAD_TOO_WIDE'
  | 'INSUFFICIENT_DEPTH'
  | 'FILL_NOT_POSITIVE';

export interface OptionsReplayQuote {
  /** Capture timestamp of the persisted quote evidence, in epoch milliseconds. */
  timestampMs: number;
  bid: number | null;
  ask: number | null;
  bidSize?: number | null;
  askSize?: number | null;
  feed: OptionsReplayQuoteFeed;
  quoteStatus: OptionsReplayQuoteStatus;
  quoteAgeMs?: number | null;
}

export interface OptionsReplayPolicyInput {
  contracts: number;
  multiplier?: number;
  commissionPerContract?: number;
  slippagePerShare?: number;
  maxSpreadPercent?: number;
  maxQuoteAgeMs?: number;
  requireDepth?: boolean;
}

export interface ResolvedOptionsReplayPolicy {
  contracts: number;
  multiplier: number;
  commissionPerContract: number;
  slippagePerShare: number;
  maxSpreadPercent: number;
  maxQuoteAgeMs: number;
  requireDepth: boolean;
}

export interface OptionsReplayLegEvidence {
  timestampMs: number;
  side: OptionsReplayEntrySide;
  feed: OptionsReplayQuoteFeed | 'MISSING';
  quoteStatus: OptionsReplayQuoteStatus;
  bid: number | null;
  ask: number | null;
  quotedSize: number | null;
  quoteAgeMs: number | null;
  fillPrice: number | null;
}

export interface OptionsReplayResult {
  schemaVersion: typeof OPTIONS_REPLAY_SCHEMA_VERSION;
  occSymbol: string;
  entrySide: OptionsReplayEntrySide;
  status: OptionsReplayStatus;
  ineligibilityReason: OptionsReplayIneligibilityReason | null;
  executionBasis: 'QUOTE_BID_ASK';
  barCloseUsed: false;
  policy: ResolvedOptionsReplayPolicy;
  entry: OptionsReplayLegEvidence;
  exit: OptionsReplayLegEvidence;
  entryFillPrice: number | null;
  exitFillPrice: number | null;
  entryNotionalDollars: number | null;
  exitNotionalDollars: number | null;
  grossPnlDollars: number | null;
  commissionsDollars: number | null;
  slippageDollars: number | null;
  spreadCostDollars: number | null;
  netPnlDollars: number | null;
  netPnlPercentOfEntryPremium: number | null;
}

const DEFAULT_POLICY: Omit<ResolvedOptionsReplayPolicy, 'contracts'> = {
  multiplier: 100,
  commissionPerContract: OPTIONS_REPLAY_DEFAULT_COMMISSION_PER_CONTRACT,
  slippagePerShare: OPTIONS_REPLAY_DEFAULT_SLIPPAGE_PER_SHARE,
  maxSpreadPercent: OPTIONS_REPLAY_DEFAULT_MAX_SPREAD_PERCENT,
  maxQuoteAgeMs: OPTIONS_REPLAY_DEFAULT_MAX_QUOTE_AGE_MS,
  requireDepth: true,
};

const MIN_MULTIPLIER = 1;
const MAX_MULTIPLIER = 1000;
const MAX_CONTRACTS = 100;
const MAX_SLIPPAGE_PER_SHARE = 0.5;
const MIN_SPREAD_LIMIT_PERCENT = 0.5;
const MAX_SPREAD_LIMIT_PERCENT = 100;
const MIN_QUOTE_AGE_LIMIT_MS = 1_000;
const MAX_QUOTE_AGE_LIMIT_MS = 600_000;

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function emptyLeg(side: OptionsReplayEntrySide, quote: OptionsReplayQuote | null | undefined): OptionsReplayLegEvidence {
  return {
    timestampMs: Number(quote?.timestampMs ?? 0),
    side,
    feed: quote?.feed ?? 'MISSING',
    quoteStatus: quote?.quoteStatus ?? 'MISSING',
    bid: quote?.bid ?? null,
    ask: quote?.ask ?? null,
    quotedSize: null,
    quoteAgeMs: quote?.quoteAgeMs ?? null,
    fillPrice: null,
  };
}

function resolvePolicy(
  input: OptionsReplayPolicyInput,
): { policy: ResolvedOptionsReplayPolicy } | { error: OptionsReplayIneligibilityReason } {
  const contracts = Number(input?.contracts);
  if (!Number.isInteger(contracts) || contracts < 1 || contracts > MAX_CONTRACTS) {
    return { error: 'INVALID_CONTRACTS' };
  }
  const multiplier = input?.multiplier === undefined ? 100 : Number(input.multiplier);
  if (!Number.isInteger(multiplier) || multiplier < MIN_MULTIPLIER || multiplier > MAX_MULTIPLIER) {
    return { error: 'INVALID_MULTIPLIER' };
  }
  const commissionRaw =
    input?.commissionPerContract === undefined
      ? OPTIONS_REPLAY_DEFAULT_COMMISSION_PER_CONTRACT
      : Number(input.commissionPerContract);
  if (!Number.isFinite(commissionRaw)) return { error: 'INVALID_COMMISSION' };
  const slippageRaw =
    input?.slippagePerShare === undefined
      ? OPTIONS_REPLAY_DEFAULT_SLIPPAGE_PER_SHARE
      : Number(input.slippagePerShare);
  if (!Number.isFinite(slippageRaw)) return { error: 'INVALID_SLIPPAGE' };
  const spreadRaw =
    input?.maxSpreadPercent === undefined
      ? OPTIONS_REPLAY_DEFAULT_MAX_SPREAD_PERCENT
      : Number(input.maxSpreadPercent);
  if (!Number.isFinite(spreadRaw)) return { error: 'INVALID_SPREAD_LIMIT' };
  const quoteAgeRaw =
    input?.maxQuoteAgeMs === undefined
      ? OPTIONS_REPLAY_DEFAULT_MAX_QUOTE_AGE_MS
      : Number(input.maxQuoteAgeMs);
  if (!Number.isFinite(quoteAgeRaw)) return { error: 'INVALID_QUOTE_AGE_LIMIT' };

  return {
    policy: {
      contracts,
      multiplier,
      commissionPerContract: round(
        Math.min(Math.max(commissionRaw, 0), OPTIONS_COMMISSION_PER_CONTRACT_MAX),
        4,
      ),
      slippagePerShare: round(
        Math.min(Math.max(slippageRaw, 0), MAX_SLIPPAGE_PER_SHARE),
        4,
      ),
      maxSpreadPercent: round(
        Math.min(Math.max(spreadRaw, MIN_SPREAD_LIMIT_PERCENT), MAX_SPREAD_LIMIT_PERCENT),
        2,
      ),
      maxQuoteAgeMs: Math.round(
        Math.min(Math.max(quoteAgeRaw, MIN_QUOTE_AGE_LIMIT_MS), MAX_QUOTE_AGE_LIMIT_MS),
      ),
      requireDepth: input?.requireDepth !== false,
    },
  };
}

interface EvaluatedLeg {
  leg: OptionsReplayLegEvidence;
  fillPrice: number | null;
  halfSpread: number | null;
  error: OptionsReplayIneligibilityReason | null;
}

/**
 * Validates one quote side and derives the executable fill for that side.
 * `tradeSide` is the action taken by the replayed position on this leg.
 */
function evaluateLeg(params: {
  quote: OptionsReplayQuote | null | undefined;
  tradeSide: OptionsReplayEntrySide;
  policy: ResolvedOptionsReplayPolicy;
}): EvaluatedLeg {
  const { quote, tradeSide, policy } = params;
  const leg = emptyLeg(tradeSide, quote);
  if (!quote) {
    return { leg, fillPrice: null, halfSpread: null, error: 'QUOTE_PRICE_INVALID' };
  }
  if (quote.feed !== 'opra') {
    return { leg, fillPrice: null, halfSpread: null, error: 'FEED_NOT_OPRA' };
  }
  if (quote.quoteStatus !== 'FRESH') {
    return { leg, fillPrice: null, halfSpread: null, error: 'QUOTE_NOT_FRESH' };
  }
  if (quote.quoteAgeMs === undefined || quote.quoteAgeMs === null) {
    return { leg, fillPrice: null, halfSpread: null, error: 'QUOTE_AGE_UNKNOWN' };
  }
  const quoteAgeMs = Number(quote.quoteAgeMs);
  if (!Number.isFinite(quoteAgeMs) || quoteAgeMs < 0) {
    return { leg, fillPrice: null, halfSpread: null, error: 'QUOTE_AGE_UNKNOWN' };
  }
  if (quoteAgeMs > policy.maxQuoteAgeMs) {
    return { leg, fillPrice: null, halfSpread: null, error: 'QUOTE_TOO_STALE' };
  }
  const bid = Number(quote.bid);
  const ask = Number(quote.ask);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) {
    return { leg, fillPrice: null, halfSpread: null, error: 'QUOTE_PRICE_INVALID' };
  }
  if (ask < bid) {
    return { leg, fillPrice: null, halfSpread: null, error: 'CROSSED_QUOTE' };
  }
  const mid = (bid + ask) / 2;
  const spreadPercent = mid > 0 ? ((ask - bid) / mid) * 100 : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(spreadPercent) || spreadPercent > policy.maxSpreadPercent) {
    return { leg, fillPrice: null, halfSpread: null, error: 'SPREAD_TOO_WIDE' };
  }

  const quotedSizeRaw = tradeSide === 'BUY' ? quote.askSize : quote.bidSize;
  const quotedSize = quotedSizeRaw === undefined || quotedSizeRaw === null ? null : Number(quotedSizeRaw);
  leg.quotedSize = quotedSize !== null && Number.isFinite(quotedSize) ? quotedSize : null;
  if (policy.requireDepth) {
    if (leg.quotedSize === null || leg.quotedSize < policy.contracts) {
      return { leg, fillPrice: null, halfSpread: (ask - bid) / 2, error: 'INSUFFICIENT_DEPTH' };
    }
  }

  const slippage = policy.slippagePerShare;
  const fillPrice = round(tradeSide === 'BUY' ? ask + slippage : bid - slippage, 4);
  if (!(fillPrice > 0)) {
    return { leg, fillPrice: null, halfSpread: (ask - bid) / 2, error: 'FILL_NOT_POSITIVE' };
  }
  leg.fillPrice = fillPrice;
  return { leg, fillPrice, halfSpread: (ask - bid) / 2, error: null };
}

export function buildOptionsHistoricalReplay(params: {
  occSymbol: string;
  entrySide: OptionsReplayEntrySide;
  entry: OptionsReplayQuote | null | undefined;
  exit: OptionsReplayQuote | null | undefined;
  policy: OptionsReplayPolicyInput;
}): OptionsReplayResult {
  const resolved = resolvePolicy(params.policy);
  const fallbackPolicy: ResolvedOptionsReplayPolicy = {
    contracts: Number.isInteger(Number(params.policy?.contracts)) ? Number(params.policy.contracts) : 0,
    ...DEFAULT_POLICY,
  };

  const policy = 'policy' in resolved ? resolved.policy : fallbackPolicy;
  const entrySide = params.entrySide;
  const exitSide: OptionsReplayEntrySide = entrySide === 'BUY' ? 'SELL' : 'BUY';

  const failure = (reason: OptionsReplayIneligibilityReason): OptionsReplayResult => ({
    schemaVersion: OPTIONS_REPLAY_SCHEMA_VERSION,
    occSymbol: params.occSymbol,
    entrySide,
    status: 'INELIGIBLE',
    ineligibilityReason: reason,
    executionBasis: 'QUOTE_BID_ASK',
    barCloseUsed: false,
    policy,
    entry: emptyLeg(entrySide, params.entry),
    exit: emptyLeg(exitSide, params.exit),
    entryFillPrice: null,
    exitFillPrice: null,
    entryNotionalDollars: null,
    exitNotionalDollars: null,
    grossPnlDollars: null,
    commissionsDollars: null,
    slippageDollars: null,
    spreadCostDollars: null,
    netPnlDollars: null,
    netPnlPercentOfEntryPremium: null,
  });

  if ('error' in resolved) return failure(resolved.error);

  const entryTimestampMs = Number(params.entry?.timestampMs);
  const exitTimestampMs = Number(params.exit?.timestampMs);
  if (
    !Number.isFinite(entryTimestampMs) ||
    !Number.isFinite(exitTimestampMs) ||
    entryTimestampMs >= exitTimestampMs
  ) {
    return failure('ENTRY_NOT_BEFORE_EXIT');
  }

  const entryEvaluated = evaluateLeg({ quote: params.entry, tradeSide: entrySide, policy });
  if (entryEvaluated.error) return failure(entryEvaluated.error);
  const exitEvaluated = evaluateLeg({ quote: params.exit, tradeSide: exitSide, policy });
  if (exitEvaluated.error) return failure(exitEvaluated.error);

  const entryFill = entryEvaluated.fillPrice!;
  const exitFill = exitEvaluated.fillPrice!;
  const direction = entrySide === 'BUY' ? 1 : -1;
  const units = policy.contracts * policy.multiplier;
  const grossPnl = (exitFill - entryFill) * direction * units;
  const commissions = policy.commissionPerContract * policy.contracts * 2;
  const slippage = policy.slippagePerShare * units * 2;
  const spreadCost = ((entryEvaluated.halfSpread ?? 0) + (exitEvaluated.halfSpread ?? 0)) * units;
  const netPnl = grossPnl - commissions;
  const entryNotional = entryFill * units;

  return {
    schemaVersion: OPTIONS_REPLAY_SCHEMA_VERSION,
    occSymbol: params.occSymbol,
    entrySide,
    status: 'FILLED',
    ineligibilityReason: null,
    executionBasis: 'QUOTE_BID_ASK',
    barCloseUsed: false,
    policy,
    entry: entryEvaluated.leg,
    exit: exitEvaluated.leg,
    entryFillPrice: round(entryFill, 4),
    exitFillPrice: round(exitFill, 4),
    entryNotionalDollars: round(entryNotional),
    exitNotionalDollars: round(exitFill * units),
    grossPnlDollars: round(grossPnl),
    commissionsDollars: round(commissions),
    slippageDollars: round(slippage),
    spreadCostDollars: round(spreadCost),
    netPnlDollars: round(netPnl),
    netPnlPercentOfEntryPremium: entryNotional > 0 ? round((netPnl / entryNotional) * 100) : null,
  };
}
