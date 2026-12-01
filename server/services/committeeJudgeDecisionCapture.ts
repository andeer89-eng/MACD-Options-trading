import { createHash } from 'node:crypto';
import { calculateLevels } from '../../src/utils/masterPlanCore.ts';
import { getLatestVolatilityMetrics, type Candle } from '../../src/utils/trullasStrategy.ts';
import type { MultiAssetEvidencePack, OptionEvidenceInput, StockEvidenceInput } from './multiAssetEvidencePack.ts';
import type { CommitteeResult } from './multiAgentCommittee.ts';
import type { JudgeResult } from './independentJudge.ts';
import type { CommitteeJudgeDecisionSnapshotInput, CommitteeJudgeOutcomeContext } from './predictionJournal.ts';

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function asClosedCandle(value: Record<string, unknown>): Candle | null {
  const timestamp = Number(value.timestamp);
  const open = Number(value.open);
  const high = Number(value.high);
  const low = Number(value.low);
  const close = Number(value.close);
  const volume = Number(value.volume ?? 0);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 ||
      ![open, high, low, close].every(item => Number.isFinite(item) && item > 0) ||
      high < Math.max(open, close, low) || low > Math.min(open, close, high) ||
      !Number.isFinite(volume) || volume < 0) return null;
  const dateStr = typeof value.dateStr === 'string'
    ? value.dateStr
    : new Date(timestamp).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  return { timestamp, dateStr, open, high, low, close, volume };
}

function buildOutcomeContext(
  pack: MultiAssetEvidencePack,
  direction: 'BULLISH' | 'BEARISH',
  decisionAt: number,
): CommitteeJudgeOutcomeContext | undefined {
  if (pack.assetClass !== 'STOCK') return undefined;
  const evidence = pack.evidence as StockEvidenceInput;
  if (evidence.technical?.closedDailyBarsOnly !== true ||
      !Array.isArray(evidence.market.candles)) return undefined;
  const candles = evidence.market.candles
    .map(candle => asClosedCandle(candle as Record<string, unknown>))
    .filter((candle): candle is Candle => candle !== null)
    .sort((a, b) => a.timestamp - b.timestamp);
  if (candles.length < 30) return undefined;
  const last = candles[candles.length - 1];
  const atr = getLatestVolatilityMetrics(candles, 14).atr;
  if (!Number.isFinite(atr) || atr <= 0) return undefined;
  const side: 'long' | 'short' = direction === 'BULLISH' ? 'long' : 'short';
  const recentBars = candles.slice(-10).map(candle => ({
    o: candle.open, h: candle.high, l: candle.low, c: candle.close,
  }));
  const levels = calculateLevels({
    symbol: pack.symbol,
    direction: side,
    currentPrice: last.close,
    atr14: atr,
    recentBars,
    dataQuality: 'live',
    asOf: new Date(last.timestamp).toISOString(),
  });
  if (!Number.isFinite(levels.stop.price) ||
      (side === 'long' ? levels.stop.price >= last.close : levels.stop.price <= last.close)) {
    return undefined;
  }
  return {
    schemaVersion: '1.0.0' as const,
    assetClass: 'STOCK' as const,
    signalTimestamp: decisionAt,
    signalDate: last.dateStr,
    direction: side,
    entryReferencePrice: last.close,
    stopPrice: levels.stop.price,
    atr,
    policyVersion: 'X1_fixed_v1' as const,
  };
}

/**
 * Builds a bounded audit snapshot from already validated Committee/Judge
 * results and the immutable Evidence Pack. It never trusts a caller-supplied
 * owner, probabilities, broker fill, or raw provider prompt.
 */
export function buildCommitteeJudgeDecisionSnapshot(params: {
  pack: MultiAssetEvidencePack;
  committee: CommitteeResult;
  judge: JudgeResult | null;
  direction: 'BULLISH' | 'BEARISH';
  model: string;
  promptVersion: string;
  now?: () => number;
}): CommitteeJudgeDecisionSnapshotInput {
  const { pack, committee, judge, direction } = params;
  const committeeGeneratedAt = committee.generatedAt;
  const createdAt = Math.max(
    (params.now ?? Date.now)(),
    committeeGeneratedAt,
    judge?.generatedAt ?? committeeGeneratedAt,
  );
  const contractOccSymbol = pack.assetClass === 'OPTION'
    ? (pack.evidence as OptionEvidenceInput).contract.occSymbol
    : null;
  const candidateId = sha256({
    packSha256: pack.canonicalSha256,
    assetClass: pack.assetClass,
    symbol: pack.symbol,
    contractId: contractOccSymbol,
    direction,
  });
  const decisionId = sha256({
    candidateId,
    createdAt,
    committeeDecision: committee.decision,
    committeeGeneratedAt,
    judgeGeneratedAt: judge?.generatedAt ?? null,
    judgeDisposition: judge?.disposition ?? null,
  });
  const outcomeContext = buildOutcomeContext(pack, direction, createdAt);
  const committeeAssessments = committee.assessments.map(assessment => ({
    role: assessment.role,
    summary: assessment.finding.summary,
    stance: assessment.finding.stance,
    confidence: assessment.finding.confidence,
    sourceRefs: [...assessment.finding.sourceRefs],
    risks: [...assessment.finding.risks],
    ...(assessment.riskControls ? {
      riskControls: {
        vetoNewRisk: assessment.riskControls.vetoNewRisk,
        maxRiskMultiplier: assessment.riskControls.maxRiskMultiplier,
        reasons: [...assessment.riskControls.reasons],
      },
    } : {}),
  }));
  return {
    decisionId,
    candidateId,
    assetClass: pack.assetClass,
    symbol: pack.symbol,
    ...(contractOccSymbol ? { contractId: contractOccSymbol } : {}),
    direction,
    createdAt,
    packId: pack.packId,
    packSha256: pack.canonicalSha256,
    asOf: pack.asOf,
    sourceCount: pack.sources.length,
    committeeGeneratedAt,
    committeeDecision: committee.decision,
    committeeRiskMultiplierCeiling: committee.riskMultiplierCeiling,
    committeeReasons: [...committee.reasons],
    committeeAssessments,
    judge: judge ? {
      generatedAt: judge.generatedAt,
      disposition: judge.disposition,
      riskMultiplier: judge.riskMultiplierCeiling,
      confidence: judge.assessment?.confidence ?? null,
      summary: judge.assessment?.summary ?? null,
      evidenceCompleteness: judge.assessment?.evidenceCompleteness ?? null,
      sourceRefs: [...(judge.assessment?.sourceRefs ?? [])],
      reasons: [...judge.reasons],
    } : null,
    model: params.model,
    promptVersion: params.promptVersion,
    ...(outcomeContext ? { outcomeContext } : {}),
  };
}
