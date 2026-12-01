import { createHash } from 'node:crypto';
import type { MultiAssetEvidencePack, StockEvidenceInput, OptionEvidenceInput } from './multiAssetEvidencePack.ts';
import type { CommitteeResult } from './multiAgentCommittee.ts';
import type { JudgeResult } from './independentJudge.ts';
import type {
  CommitteeReviewInput,
  CommitteeReviewCandidate,
} from './committeeReviewJournal.ts';

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isoDate(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

const DETERMINISTIC_JUDGE_REJECT_REASONS = new Set([
  'SOURCE_TIMESTAMP_OUTSIDE_AS_OF_WINDOW',
  'STOCK_MARKET_EVIDENCE_STALE',
  'STOCK_MARKET_CANDLES_MISSING',
  'POINT_IN_TIME_FUNDAMENTAL_VIOLATION',
  'OPTION_QUOTE_STALE',
  'OPTION_EXPIRED_OR_EXPIRING_TODAY',
  'OPTION_ASK_NOT_EXECUTABLE',
  'EVIDENCE_PROVENANCE_MISSING',
  'ZERO_RISK_BUDGET',
]);

function stockCandidate(
  evidence: StockEvidenceInput,
): Extract<CommitteeReviewCandidate, { assetClass: 'STOCK' }> | null {
  const technical = record(evidence.technical);
  const confluence = record(technical?.confluence360);
  const executionPlan = record(confluence?.executionPlan);
  const marketCandles = Array.isArray(evidence.market?.candles) ? evidence.market.candles : [];
  const closedDailyBarsOnly = technical?.closedDailyBarsOnly === true;
  if (!closedDailyBarsOnly || !executionPlan) return null;

  const closed = marketCandles
    .map((raw) => record(raw))
    .filter((candle): candle is Record<string, unknown> => {
      if (!candle) return false;
      const timestamp = Number(candle.timestamp);
      return Number.isSafeInteger(timestamp) &&
        timestamp > 0 &&
        timestamp + 86_400_000 <= evidence.market.retrievedAt &&
        positive(Number(candle.close));
    })
    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
  const last = closed.at(-1);
  if (!last) return null;

  const entryReferencePrice = Number(executionPlan.entryTrigger);
  const stopPrice = Number(executionPlan.stopLoss);
  const atr = Math.abs(entryReferencePrice - stopPrice) / 1.2;
  if (!positive(entryReferencePrice) || !positive(stopPrice) ||
      entryReferencePrice === stopPrice || !positive(atr)) return null;

  const signalTimestamp = Number(last.timestamp);
  const signalDate = typeof last.dateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(last.dateStr)
    ? last.dateStr
    : isoDate(signalTimestamp);
  const ml4t = record(technical?.ml4tProfile);
  const marketHealth = record(technical?.marketHealth);
  const direction = String(technical?.direction || '').toUpperCase() === 'BEARISH' ? 'short' : 'long';

  return {
    assetClass: 'STOCK',
    data: {
      direction,
      signalTimestamp,
      signalDate,
      entryReferencePrice,
      stopPrice,
      atr,
      ...(positive(Number(executionPlan.target1)) ? { tp1Price: Number(executionPlan.target1) } : {}),
      ...(positive(Number(executionPlan.target2)) ? { tp2Price: Number(executionPlan.target2) } : {}),
      ...(typeof confluence?.overallScore === 'number' && Number.isFinite(confluence.overallScore)
        ? { confluenceScore: confluence.overallScore }
        : {}),
      ...(typeof ml4t?.ml4tScore === 'number' && Number.isFinite(ml4t.ml4tScore)
        ? { ml4tScore: ml4t.ml4tScore }
        : {}),
      ...(typeof marketHealth?.safetyStatus === 'string'
        ? { macroSafety: marketHealth.safetyStatus }
        : {}),
    },
  };
}

function optionCandidate(
  evidence: OptionEvidenceInput,
): Extract<CommitteeReviewCandidate, { assetClass: 'OPTION' }> | null {
  const quote = evidence.quote;
  const bid = Number(quote?.bid);
  const ask = Number(quote?.ask);
  const quoteAt = Number(quote?.quoteAt);
  const underlyingPrice = Number(quote?.underlyingPrice);
  const entryPremium = (bid + ask) / 2;
  const greeks = quote?.greeks;
  if (!positive(bid) || !positive(ask) || ask < bid ||
      !positive(quoteAt) || !positive(underlyingPrice) || !positive(entryPremium) ||
      ![greeks?.delta, greeks?.gamma, greeks?.theta, greeks?.vega, quote.impliedVolatility]
        .every((value) => typeof value === 'number' && Number.isFinite(value)) ||
      quote.impliedVolatility < 0) return null;
  const feed = /\(opra\)/i.test(evidence.market.provider) ? 'opra' : 'indicative';
  return {
    assetClass: 'OPTION',
    data: {
      contractId: evidence.contract.occSymbol,
      signalTimestamp: quoteAt,
      signalDate: isoDate(quoteAt),
      entryPremium,
      underlyingPrice,
      bid,
      ask,
      feed,
      quoteAt,
      delta: greeks.delta,
      gamma: greeks.gamma,
      theta: greeks.theta,
      vega: greeks.vega,
      impliedVolatility: quote.impliedVolatility,
    },
  };
}

/**
 * Converts the exact immutable Evidence Pack + Committee/Judge result into the
 * separately stored review record. Missing role/Judge output is INCOMPLETE,
 * never an inferred thesis rejection.
 */
export function buildCommitteeReviewInput(params: {
  ownerId: string;
  pack: MultiAssetEvidencePack;
  committee: CommitteeResult;
  judge: JudgeResult | null;
  capturedAt: number;
}): CommitteeReviewInput {
  const { ownerId, pack, committee, judge, capturedAt } = params;
  if (!ownerId || !/^[A-Za-z0-9_-]{1,128}$/.test(ownerId) ||
      !Number.isSafeInteger(capturedAt) || capturedAt <= 0) {
    throw new Error('INVALID_COMMITTEE_REVIEW_OWNER_OR_TIME');
  }

  let candidate: CommitteeReviewCandidate = null;
  let contractId: string | undefined;
  let signalTimestamp = pack.asOf;
  let signalDate = isoDate(pack.asOf);

  if (pack.assetClass === 'STOCK') {
    candidate = stockCandidate(pack.evidence as StockEvidenceInput);
  } else {
    const evidence = pack.evidence as OptionEvidenceInput;
    contractId = evidence.contract.occSymbol;
    candidate = optionCandidate(evidence);
  }

  if (candidate?.assetClass === 'STOCK') {
    signalTimestamp = candidate.data.signalTimestamp;
    signalDate = candidate.data.signalDate;
  } else if (candidate?.assetClass === 'OPTION') {
    signalTimestamp = candidate.data.signalTimestamp;
    signalDate = candidate.data.signalDate;
  }

  const assessment = judge?.assessment ?? null;
  const deterministicJudgeReject = Boolean(
    judge &&
    judge.disposition === 'REJECT' &&
    !assessment &&
    judge.reasons.length > 0 &&
    judge.reasons.every((reason) => DETERMINISTIC_JUDGE_REJECT_REASONS.has(reason)),
  );
  const committeeComplete = committee.assessments.length === 4;
  let governanceDisposition: CommitteeReviewInput['governanceDisposition'];
  if (committee.decision === 'VETO') {
    governanceDisposition = committeeComplete ? 'REJECT' : 'INCOMPLETE';
  } else if (deterministicJudgeReject) {
    governanceDisposition = 'REJECT';
  } else if (!assessment) {
    governanceDisposition = 'INCOMPLETE';
  } else {
    governanceDisposition = judge!.disposition;
  }

  const judgeDisposition = assessment
    ? judge!.disposition
    : deterministicJudgeReject
      ? 'REJECT'
      : null;
  const judgeSummary = assessment?.summary ??
    (deterministicJudgeReject ? judge!.reasons.join('; ').slice(0, 2000) : null);
  const riskMultiplier = governanceDisposition === 'APPROVE' || governanceDisposition === 'REDUCE'
    ? Math.max(0, Math.min(1, judge!.riskMultiplierCeiling))
    : 0;
  const sourceRefs = [...new Set([
    ...committee.assessments.flatMap((item) => item.finding.sourceRefs),
    ...(assessment?.sourceRefs ?? []),
  ])].slice(0, 50);
  const createdAt = Math.max(capturedAt, committee.generatedAt, judge?.generatedAt ?? 0);
  const input: Omit<CommitteeReviewInput, 'reviewId'> = {
    assetClass: pack.assetClass,
    symbol: pack.symbol,
    ...(contractId ? { contractId } : {}),
    createdAt,
    evidencePackId: pack.packId,
    evidencePackSha256: pack.canonicalSha256,
    signalTimestamp,
    signalDate,
    committeeDecision: committee.decision,
    committeeAssessmentsReceived: committee.assessments.length,
    committeeReasons: committee.reasons.slice(0, 30).map((reason) => String(reason).slice(0, 500)),
    governanceDisposition,
    judgeDisposition,
    judgeSummary,
    judgeConfidence: assessment?.confidence ?? null,
    riskMultiplier,
    model: committee.model || 'unassigned',
    promptVersion: committee.promptVersion || 'unassigned',
    sourceRefs,
    candidate,
  };
  return {
    ...input,
    reviewId: sha256({ ownerId, ...input }),
  };
}
