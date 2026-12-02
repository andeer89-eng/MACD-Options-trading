import { createHash } from 'node:crypto';

export type PredictionAssetClass = 'STOCK' | 'OPTION';
export type PredictionOutcomeClass = 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';
export type PredictionProbabilities = { positive: number; neutral: number; negative: number };
export type PredictionOriginKind = 'STOCK_BOT' | 'OPTION_BOT' | 'WATCHLIST' | 'SCANNER' | 'CHART' | 'MANUAL' | 'RESEARCH';
export type PredictionOrigin = {
  kind: PredictionOriginKind;
  sourceId: string;
  strategyId?: string;
  decisionId?: string;
  candidateId?: string;
  runId?: string;
};
export type PredictionSnapshotInput = {
  predictionId: string; assetClass: PredictionAssetClass; symbol: string; contractId?: string;
  createdAt: number; targetAt: number; evidencePackId: string; evidencePackSha256: string;
  committeeGeneratedAt: number; judgeGeneratedAt: number; disposition: 'APPROVE' | 'REDUCE' | 'REJECT';
  riskMultiplier: number; confidence: number; probabilities: PredictionProbabilities;
  sourceRefs: string[]; origin?: PredictionOrigin; model?: { provider: string; model: string; promptVersion: string };
};
export type StockOutcome = { assetClass: 'STOCK'; realizedAt: number; observedAt: number; outcome: PredictionOutcomeClass; totalReturnPct: number; benchmarkReturnPct?: number; labelSource: string };
export type OptionOutcome = { assetClass: 'OPTION'; realizedAt: number; observedAt: number; outcome: PredictionOutcomeClass; contractReturnPct: number; underlyingReturnPct: number; exitMethod: 'CLOSED' | 'MARK_TO_MARKET' | 'EXPIRED'; entryPremium: number; exitValue: number; labelSource: string };
export type PredictionOutcome = StockOutcome | OptionOutcome;
export type PredictionSnapshot = PredictionSnapshotInput & { schemaVersion: '1.0.0'; recordedAt: number; inputSha256: string; snapshotSha256: string };

export type BotDecisionType = 'ENTRY_PROPOSAL' | 'ENTRY_BLOCKED';

export interface StockDecisionOutcomeContext {
  schemaVersion: '1.0.0';
  assetClass: 'STOCK';
  signalTimestamp: number;
  signalDate: string;
  direction: 'long';
  entryReferencePrice: number;
  stopPrice: number;
  atr: number;
  policyVersion: 'X1_fixed_v1';
}

export interface StockBotDecisionOutcome {
  schemaVersion: '1.0.0';
  decisionId: string;
  candidateId: string;
  assetClass: 'STOCK';
  symbol: string;
  counterfactual: true;
  disposition: 'APPROVE' | 'REJECT';
  status: 'CLOSED';
  outcome: PredictionOutcomeClass;
  signalTimestamp: number;
  realizedAt: number;
  observedAt: number;
  entryFillPrice: number;
  exitPrice: number;
  exitReason: string;
  barsHeld: number;
  rGross: number;
  costR: number;
  rNet: number;
  mfeR: number;
  maeR: number;
  policyVersion: 'X1_fixed_v1';
  dataSource: 'YAHOO_FINANCE_DAILY';
  dataSha256: string;
  barsObserved: number;
  labelSource: 'SHADOW_TRIPLE_BARRIER_COUNTERFACTUAL_V1';
}
export type BotDecisionSnapshotInput = {
  decisionId: string;
  botId: 'STOCK_BOT' | 'OPTION_BOT';
  assetClass: PredictionAssetClass;
  runId: string;
  candidateId: string;
  strategyId: string;
  symbol: string;
  contractId?: string;
  createdAt: number;
  decisionType: BotDecisionType;
  disposition: 'APPROVE' | 'REJECT';
  action?: 'BUY' | 'SELL';
  quantity?: number;
  candidateSha256: string;
  outcomeContext?: StockDecisionOutcomeContext;
  reasonCodes: string[];
  sourceRefs: string[];
  risk: {
    status: 'OK' | 'CAUTION' | 'HALTED' | 'DATA_INVALID';
    allowNewEntries: boolean;
    equity: number;
    reasons: string[];
  };
  evidence: {
    strategyVersion: string;
    capturedAt: string;
    inputDigest: string;
    configDigest: string;
    brokerSnapshotDigest: string;
    marketDataDigest: string;
    marketHealthDigest: string;
  };
};
export type BotDecisionSnapshot = BotDecisionSnapshotInput & {
  schemaVersion: '1.0.0';
  recordedAt: number;
  inputSha256: string;
  snapshotSha256: string;
};

export interface CommitteeJudgeOutcomeContext {
  schemaVersion: '1.0.0';
  assetClass: 'STOCK';
  signalTimestamp: number;
  signalDate: string;
  direction: 'long' | 'short';
  entryReferencePrice: number;
  stopPrice: number;
  atr: number;
  policyVersion: 'X1_fixed_v1';
}

export interface CommitteeAgentAuditSnapshot {
  role: 'STRATEGIST' | 'BULL' | 'BEAR' | 'RISK';
  summary: string;
  stance: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  confidence: number;
  sourceRefs: string[];
  risks: string[];
  riskControls?: {
    vetoNewRisk: boolean;
    maxRiskMultiplier: number;
    reasons: string[];
  };
}

export interface CommitteeJudgeAssessmentSnapshot {
  generatedAt: number;
  disposition: 'APPROVE' | 'REDUCE' | 'REJECT';
  riskMultiplier: number;
  confidence: number | null;
  summary: string | null;
  evidenceCompleteness: 'COMPLETE' | 'PARTIAL' | 'INSUFFICIENT' | null;
  sourceRefs: string[];
  reasons: string[];
}

export interface CommitteeJudgeDecisionSnapshotInput {
  decisionId: string;
  candidateId: string;
  assetClass: 'STOCK' | 'OPTION';
  symbol: string;
  contractId?: string;
  direction: 'BULLISH' | 'BEARISH';
  createdAt: number;
  packId: string;
  packSha256: string;
  asOf: number;
  sourceCount: number;
  committeeGeneratedAt: number;
  committeeDecision: 'ADVANCE_TO_JUDGE' | 'VETO';
  committeeRiskMultiplierCeiling: number;
  committeeReasons: string[];
  committeeAssessments: CommitteeAgentAuditSnapshot[];
  judge: CommitteeJudgeAssessmentSnapshot | null;
  model: string;
  promptVersion: string;
  outcomeContext?: CommitteeJudgeOutcomeContext;
}

export type CommitteeJudgeDecisionSnapshot = CommitteeJudgeDecisionSnapshotInput & {
  schemaVersion: '1.0.0';
  recordedAt: number;
  inputSha256: string;
  snapshotSha256: string;
};

export interface CommitteeJudgeDecisionOutcome {
  schemaVersion: '1.0.0';
  decisionId: string;
  candidateId: string;
  assetClass: 'STOCK';
  symbol: string;
  counterfactual: true;
  committeeDecision: 'ADVANCE_TO_JUDGE' | 'VETO';
  judgeDisposition: 'APPROVE' | 'REDUCE' | 'REJECT' | null;
  effectiveDisposition: 'APPROVE' | 'REDUCE' | 'REJECT';
  direction: 'long' | 'short';
  status: 'CLOSED';
  outcome: PredictionOutcomeClass;
  signalTimestamp: number;
  realizedAt: number;
  observedAt: number;
  entryFillPrice: number;
  exitPrice: number;
  exitReason: string;
  barsHeld: number;
  rGross: number;
  costR: number;
  rNet: number;
  mfeR: number;
  maeR: number;
  policyVersion: 'X1_fixed_v1';
  dataSource: 'YAHOO_FINANCE_DAILY';
  dataSha256: string;
  barsObserved: number;
  labelSource: 'COMMITTEE_JUDGE_TRIPLE_BARRIER_COUNTERFACTUAL_V1';
}
/**
 * Terminal, append-only record for a decision that can never be labeled under the
 * current policy. Only deterministic causes belong here: a decision whose price
 * basis is permanently different (a split between the decision and the daily
 * series) cannot produce an honest counterfactual exit, so re-reading it on every
 * pass would only keep it in the pending window forever. Transient causes (missing
 * or delayed market data) must stay pending and be retried.
 */
export type CommitteeJudgeOutcomeSkipReason = 'PRICE_BASIS_MISMATCH' | 'MARKET_DATA_UNAVAILABLE';
/**
 * Retry policy for decisions whose daily series cannot be fetched. Attempts are
 * spaced so a provider outage cannot burn the whole budget in one pass, and the
 * count is capped because a symbol that never resolves will not start resolving.
 */
export const COMMITTEE_JUDGE_ATTEMPT_POLICY = {
  maxAttempts: 3,
  retryBackoffMs: 6 * 60 * 60_000,
} as const;
export type CommitteeJudgeLabelAttemptReason = 'HISTORICAL_DATA_UNAVAILABLE';
export interface CommitteeJudgeLabelAttempt {
  schemaVersion: '1.0.0';
  decisionId: string;
  candidateId: string;
  symbol: string;
  reason: CommitteeJudgeLabelAttemptReason;
  attempt: number;
  attemptedAt: number;
}
export interface CommitteeJudgeOutcomeSkip {
  schemaVersion: '1.0.0';
  decisionId: string;
  candidateId: string;
  symbol: string;
  assetClass: 'STOCK';
  reason: CommitteeJudgeOutcomeSkipReason;
  policyVersion: 'X1_fixed_v1';
  skippedAt: number;
}
export type PredictionEvent =
  | { sequence: number; eventType: 'PREDICTION_RECORDED'; prediction: PredictionSnapshot; prevHash: string; eventHash: string }
  | { sequence: number; eventType: 'OUTCOME_LABELED'; predictionId: string; outcome: PredictionOutcome; prevHash: string; eventHash: string }
  | { sequence: number; eventType: 'BOT_DECISION_RECORDED'; decision: BotDecisionSnapshot; prevHash: string; eventHash: string }
  | { sequence: number; eventType: 'BOT_DECISION_OUTCOME_RECORDED'; outcome: StockBotDecisionOutcome; prevHash: string; eventHash: string }
  | { sequence: number; eventType: 'COMMITTEE_JUDGE_DECISION_RECORDED'; decision: CommitteeJudgeDecisionSnapshot; prevHash: string; eventHash: string }
  | { sequence: number; eventType: 'COMMITTEE_JUDGE_OUTCOME_RECORDED'; outcome: CommitteeJudgeDecisionOutcome; prevHash: string; eventHash: string }
  | { sequence: number; eventType: 'COMMITTEE_JUDGE_OUTCOME_SKIPPED'; skip: CommitteeJudgeOutcomeSkip; prevHash: string; eventHash: string }
  | { sequence: number; eventType: 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED'; attempt: CommitteeJudgeLabelAttempt; prevHash: string; eventHash: string };
type PredictionEventBody = PredictionEvent extends infer E ? E extends PredictionEvent ? Omit<E, 'sequence' | 'prevHash' | 'eventHash'> : never : never;
export type JournalErrorCode = 'INVALID_PREDICTION' | 'PREDICTION_ID_COLLISION' | 'INVALID_BOT_DECISION' | 'BOT_DECISION_ID_COLLISION' | 'PREDICTION_NOT_FOUND' | 'OUTCOME_ASSET_CLASS_MISMATCH' | 'OUTCOME_BEFORE_TARGET' | 'OUTCOME_ALREADY_LABELED' | 'INVALID_OUTCOME' | 'BOT_DECISION_NOT_FOUND' | 'BOT_DECISION_OUTCOME_ALREADY_LABELED' | 'INVALID_BOT_DECISION_OUTCOME' | 'COMMITTEE_JUDGE_DECISION_NOT_FOUND' | 'COMMITTEE_JUDGE_DECISION_ID_COLLISION' | 'INVALID_COMMITTEE_JUDGE_DECISION' | 'COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED' | 'INVALID_COMMITTEE_JUDGE_OUTCOME' | 'COMMITTEE_JUDGE_DECISION_SKIPPED' | 'COMMITTEE_JUDGE_SKIP_CONFLICT' | 'INVALID_COMMITTEE_JUDGE_SKIP' | 'INVALID_COMMITTEE_JUDGE_ATTEMPT' | 'JOURNAL_CHAIN_INVALID';
export class PredictionJournalError extends Error {
  constructor(readonly code: JournalErrorCode) { super(code); this.name = 'PredictionJournalError'; }
}
const GENESIS = '0'.repeat(64);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  const o = v as Record<string, unknown>;
  return '{' + Object.keys(o).sort().filter(k => o[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
}
function validProbabilities(p: PredictionProbabilities): boolean {
  return !!p && [p.positive, p.neutral, p.negative].every(v => finite(v) && v >= 0 && v <= 1) &&
    Math.abs(p.positive + p.neutral + p.negative - 1) < 1e-8;
}
function validatePrediction(p: PredictionSnapshotInput, now: number): void {
  if (!p || !text(p.predictionId) || p.predictionId.length > 128 ||
      !['STOCK', 'OPTION'].includes(p.assetClass) || !/^[A-Z0-9._-]{1,24}$/.test(p.symbol) ||
      !finite(p.createdAt) || !finite(p.targetAt) || p.createdAt <= 0 || p.targetAt <= p.createdAt || p.createdAt > now ||
      !text(p.evidencePackId) || !/^[a-f0-9]{64}$/.test(p.evidencePackSha256) ||
      !finite(p.committeeGeneratedAt) || !finite(p.judgeGeneratedAt) ||
      p.committeeGeneratedAt < p.createdAt || p.judgeGeneratedAt < p.committeeGeneratedAt || p.judgeGeneratedAt > now ||
      !['APPROVE', 'REDUCE', 'REJECT'].includes(p.disposition) || !finite(p.riskMultiplier) ||
      p.riskMultiplier < 0 || p.riskMultiplier > 1 || !finite(p.confidence) || p.confidence < 0 || p.confidence > 1 ||
      !validProbabilities(p.probabilities) || !Array.isArray(p.sourceRefs) || !p.sourceRefs.length || !p.sourceRefs.every(text) ||
      (p.assetClass === 'OPTION' && !text(p.contractId)) || (p.assetClass === 'STOCK' && p.contractId !== undefined) ||
      (p.origin !== undefined && (!p.origin || !['STOCK_BOT', 'OPTION_BOT', 'WATCHLIST', 'SCANNER', 'CHART', 'MANUAL', 'RESEARCH'].includes(p.origin.kind) ||
        !text(p.origin.sourceId) || p.origin.sourceId.length > 128 ||
        ['strategyId', 'decisionId', 'candidateId', 'runId'].some(key => p.origin?.[key as keyof typeof p.origin] !== undefined &&
          (!text(p.origin[key as keyof typeof p.origin]) || (p.origin[key as keyof typeof p.origin] as string).length > 128)) ||
        (p.origin.kind === 'STOCK_BOT' && p.assetClass !== 'STOCK') ||
        (p.origin.kind === 'OPTION_BOT' && p.assetClass !== 'OPTION'))) ||
      (p.model && (!text(p.model.provider) || !text(p.model.model) || !text(p.model.promptVersion)))) {
    throw new PredictionJournalError('INVALID_PREDICTION');
  }
}
function validateBotDecision(input: BotDecisionSnapshotInput, now: number): void {
  const expectedAsset = input?.botId === 'STOCK_BOT' ? 'STOCK' : input?.botId === 'OPTION_BOT' ? 'OPTION' : null;
  const validTextList = (values: unknown, maxItems: number, maxLength: number) =>
    Array.isArray(values) && values.length > 0 && values.length <= maxItems &&
    values.every(value => text(value) && value.length <= maxLength);
  const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const occ = typeof input?.contractId === 'string'
    ? input.contractId.match(/^([A-Z0-9]{1,6})\d{6}[CP]\d{8}$/)
    : null;
  const risk = input?.risk;
  const evidence = input?.evidence;
  const decisionTime = input?.createdAt;
  const evidenceTime = evidence && typeof evidence.capturedAt === 'string' ? Date.parse(evidence.capturedAt) : NaN;
  if (!input || !text(input.decisionId) || !/^[A-Za-z0-9_-]{1,128}$/.test(input.decisionId) ||
      !text(input.runId) || !/^[A-Za-z0-9_-]{1,128}$/.test(input.runId) ||
      !text(input.candidateId) || !/^[A-Za-z0-9_-]{1,128}$/.test(input.candidateId) ||
      !text(input.strategyId) || input.strategyId.length > 128 ||
      !expectedAsset || input.assetClass !== expectedAsset ||
      !['STOCK', 'OPTION'].includes(input.assetClass) ||
      !/^[A-Z0-9._-]{1,24}$/.test(String(input.symbol || '')) ||
      (input.assetClass === 'OPTION' && (!occ || !occ[1].startsWith(input.symbol))) ||
      (input.assetClass === 'STOCK' && input.contractId !== undefined) ||
      !finite(decisionTime) || decisionTime <= 0 || decisionTime > now ||
      !['ENTRY_PROPOSAL', 'ENTRY_BLOCKED'].includes(input.decisionType) ||
      !['APPROVE', 'REJECT'].includes(input.disposition) ||
      (input.decisionType === 'ENTRY_PROPOSAL' && input.disposition !== 'APPROVE') ||
      (input.decisionType === 'ENTRY_PROPOSAL' && risk?.allowNewEntries !== true) ||
      (input.decisionType === 'ENTRY_BLOCKED' && input.disposition !== 'REJECT') ||
      (input.action !== undefined && !['BUY', 'SELL'].includes(input.action)) ||
      (input.quantity !== undefined && (!finite(input.quantity) || input.quantity <= 0)) ||
      ((input.action === undefined) !== (input.quantity === undefined)) ||
      (input.decisionType === 'ENTRY_PROPOSAL' && (input.action === undefined || input.quantity === undefined)) ||
      !digest(input.candidateSha256) ||
      (input.outcomeContext !== undefined && (() => {
        const context = input.outcomeContext;
        return !context || context.schemaVersion !== '1.0.0' || context.assetClass !== 'STOCK' ||
          !finite(context.signalTimestamp) || context.signalTimestamp <= 0 ||
          context.signalTimestamp > input.createdAt ||
          !/^\d{4}-\d{2}-\d{2}$/.test(context.signalDate) ||
          context.direction !== 'long' ||
          !finite(context.entryReferencePrice) || context.entryReferencePrice <= 0 ||
          !finite(context.stopPrice) || context.stopPrice <= 0 || context.stopPrice >= context.entryReferencePrice ||
          !finite(context.atr) || context.atr <= 0 ||
          context.policyVersion !== 'X1_fixed_v1';
      })()) ||
      !validTextList(input.reasonCodes, 50, 240) ||
      !validTextList(input.sourceRefs, 20, 512) ||
      !risk || !['OK', 'CAUTION', 'HALTED', 'DATA_INVALID'].includes(risk.status) ||
      typeof risk.allowNewEntries !== 'boolean' || !finite(risk.equity) || risk.equity < 0 ||
      !Array.isArray(risk.reasons) || risk.reasons.length > 50 ||
      !risk.reasons.every(reason => text(reason) && reason.length <= 240) ||
      !evidence || !text(evidence.strategyVersion) || evidence.strategyVersion.length > 128 ||
      !Number.isFinite(evidenceTime) || evidenceTime <= 0 || evidenceTime > now ||
      !digest(evidence.inputDigest) || !digest(evidence.configDigest) ||
      !digest(evidence.brokerSnapshotDigest) || !digest(evidence.marketDataDigest) ||
      !digest(evidence.marketHealthDigest)) {
    throw new PredictionJournalError('INVALID_BOT_DECISION');
  }
}
function validateBotDecisionOutcome(
  outcome: StockBotDecisionOutcome,
  decision: BotDecisionSnapshot,
  now: number,
): void {
  if (!outcome || outcome.schemaVersion !== '1.0.0' ||
      outcome.decisionId !== decision.decisionId || outcome.candidateId !== decision.candidateId ||
      outcome.assetClass !== 'STOCK' || decision.assetClass !== 'STOCK' ||
      outcome.symbol !== decision.symbol || outcome.counterfactual !== true ||
      outcome.disposition !== decision.disposition || outcome.status !== 'CLOSED' ||
      !['POSITIVE', 'NEUTRAL', 'NEGATIVE'].includes(outcome.outcome) ||
      !finite(outcome.signalTimestamp) || outcome.signalTimestamp !== decision.outcomeContext?.signalTimestamp ||
      !finite(outcome.realizedAt) || outcome.realizedAt <= decision.createdAt ||
      !finite(outcome.observedAt) || outcome.observedAt < outcome.realizedAt || outcome.observedAt > now ||
      !finite(outcome.entryFillPrice) || outcome.entryFillPrice <= 0 ||
      !finite(outcome.exitPrice) || outcome.exitPrice <= 0 ||
      !text(outcome.exitReason) || outcome.exitReason.length > 64 ||
      !Number.isInteger(outcome.barsHeld) || outcome.barsHeld < 1 || outcome.barsHeld > 15 ||
      ![outcome.rGross, outcome.costR, outcome.rNet, outcome.mfeR, outcome.maeR].every(finite) ||
      Math.abs(outcome.rNet - (outcome.rGross - outcome.costR)) > 0.0002 ||
      outcome.policyVersion !== 'X1_fixed_v1' ||
      outcome.dataSource !== 'YAHOO_FINANCE_DAILY' ||
      !/^[a-f0-9]{64}$/.test(outcome.dataSha256) ||
      !Number.isSafeInteger(outcome.barsObserved) || outcome.barsObserved < outcome.barsHeld ||
      outcome.barsObserved > 1000 ||
      outcome.labelSource !== 'SHADOW_TRIPLE_BARRIER_COUNTERFACTUAL_V1') {
    throw new PredictionJournalError('INVALID_BOT_DECISION_OUTCOME');
  }
  if (!decision.outcomeContext) {
    throw new PredictionJournalError('INVALID_BOT_DECISION_OUTCOME');
  }
}

function validEvidenceRefs(refs: unknown, sourceCount: number, allowEmpty = false): refs is string[] {
  return Array.isArray(refs) && (allowEmpty || refs.length > 0) && refs.length <= 50 &&
    refs.every(ref => typeof ref === 'string' && /^source:\d+$/.test(ref) &&
      Number(ref.slice(7)) < sourceCount);
}

function validateCommitteeJudgeDecision(
  input: CommitteeJudgeDecisionSnapshotInput,
  now: number,
): void {
  const validTextList = (values: unknown, maxItems: number, maxLength: number, allowEmpty = false) =>
    Array.isArray(values) && values.length <= maxItems && (allowEmpty || values.length > 0) &&
      values.every(value => text(value) && value.length <= maxLength);
  const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const roles = new Set<string>();
  const context = input?.outcomeContext;
  const judge = input?.judge;
  const optionContract = input?.assetClass === 'OPTION' && typeof input.contractId === 'string'
    ? input.contractId.match(/^([A-Z0-9]{1,6})\d{6}[CP]\d{8}$/)
    : null;
  const validContext = context === undefined || (
    context.schemaVersion === '1.0.0' && context.assetClass === 'STOCK' &&
    input.assetClass === 'STOCK' &&
    Number.isSafeInteger(context.signalTimestamp) && context.signalTimestamp > 0 &&
    context.signalTimestamp <= input.createdAt &&
    /^\d{4}-\d{2}-\d{2}$/.test(context.signalDate) &&
    ['long', 'short'].includes(context.direction) &&
    finite(context.entryReferencePrice) && context.entryReferencePrice > 0 &&
    finite(context.stopPrice) && context.stopPrice > 0 &&
    (context.direction === 'long' ? context.stopPrice < context.entryReferencePrice :
      context.stopPrice > context.entryReferencePrice) &&
    finite(context.atr) && context.atr > 0 &&
    context.policyVersion === 'X1_fixed_v1'
  );
  for (const assessment of Array.isArray(input?.committeeAssessments) ? input.committeeAssessments : []) {
    if (!assessment || !['STRATEGIST', 'BULL', 'BEAR', 'RISK'].includes(assessment.role) ||
        roles.has(assessment.role) || !text(assessment.summary) || assessment.summary.length > 4000 ||
        !['BULLISH', 'BEARISH', 'NEUTRAL'].includes(assessment.stance) ||
        !finite(assessment.confidence) || assessment.confidence < 0 || assessment.confidence > 1 ||
        !validEvidenceRefs(assessment.sourceRefs, input.sourceCount) ||
        !validTextList(assessment.risks, 30, 500)) {
      throw new PredictionJournalError('INVALID_COMMITTEE_JUDGE_DECISION');
    }
    roles.add(assessment.role);
    if (assessment.role === 'RISK') {
      const controls = assessment.riskControls;
      if (!controls || typeof controls.vetoNewRisk !== 'boolean' ||
          !finite(controls.maxRiskMultiplier) || controls.maxRiskMultiplier < 0 ||
          controls.maxRiskMultiplier > 1 || !validTextList(controls.reasons, 30, 500)) {
        throw new PredictionJournalError('INVALID_COMMITTEE_JUDGE_DECISION');
      }
    } else if (assessment.riskControls !== undefined) {
      throw new PredictionJournalError('INVALID_COMMITTEE_JUDGE_DECISION');
    }
  }
  if (!input || !text(input.decisionId) || !/^[a-f0-9]{64}$/.test(input.decisionId) ||
      !text(input.candidateId) || !/^[a-f0-9]{64}$/.test(input.candidateId) ||
      !['STOCK', 'OPTION'].includes(input.assetClass) ||
      !/^[A-Z0-9._-]{1,24}$/.test(input.symbol) ||
      (input.assetClass === 'OPTION' && (!optionContract || !optionContract[1].startsWith(input.symbol))) ||
      (input.assetClass === 'STOCK' && input.contractId !== undefined) ||
      !['BULLISH', 'BEARISH'].includes(input.direction) ||
      !finite(input.createdAt) || input.createdAt <= 0 || input.createdAt > now ||
      !text(input.packId) || input.packId.length > 128 || !digest(input.packSha256) ||
      !finite(input.asOf) || input.asOf <= 0 || input.asOf > input.createdAt ||
      !Number.isSafeInteger(input.sourceCount) || input.sourceCount < 1 || input.sourceCount > 100 ||
      !finite(input.committeeGeneratedAt) || input.committeeGeneratedAt < input.asOf ||
      input.committeeGeneratedAt > input.createdAt ||
      !['ADVANCE_TO_JUDGE', 'VETO'].includes(input.committeeDecision) ||
      !finite(input.committeeRiskMultiplierCeiling) || input.committeeRiskMultiplierCeiling < 0 ||
      input.committeeRiskMultiplierCeiling > 1 ||
      !validTextList(input.committeeReasons, 50, 500, true) ||
      !Array.isArray(input.committeeAssessments) || input.committeeAssessments.length > 4 ||
      !text(input.model) || input.model.length > 128 || !text(input.promptVersion) || input.promptVersion.length > 128 ||
      !validContext ||
      (input.committeeDecision === 'ADVANCE_TO_JUDGE' && (!judge || roles.size !== 4)) ||
      (input.committeeDecision === 'VETO' && judge !== null) ||
      (judge !== null && (!judge || !finite(judge.generatedAt) ||
        judge.generatedAt < input.committeeGeneratedAt || judge.generatedAt > input.createdAt ||
        !['APPROVE', 'REDUCE', 'REJECT'].includes(judge.disposition) ||
        !finite(judge.riskMultiplier) || judge.riskMultiplier < 0 || judge.riskMultiplier > 1 ||
        (judge.disposition === 'REJECT' && judge.riskMultiplier !== 0) ||
        (judge.disposition === 'REDUCE' && judge.riskMultiplier > input.committeeRiskMultiplierCeiling) ||
        (judge.confidence !== null && (!finite(judge.confidence) || judge.confidence < 0 || judge.confidence > 1)) ||
        (judge.summary !== null && (!text(judge.summary) || judge.summary.length > 4000)) ||
        (judge.evidenceCompleteness !== null && !['COMPLETE', 'PARTIAL', 'INSUFFICIENT'].includes(judge.evidenceCompleteness)) ||
        !validEvidenceRefs(judge.sourceRefs, input.sourceCount, true) ||
        !validTextList(judge.reasons, 50, 500, true)))) {
    throw new PredictionJournalError('INVALID_COMMITTEE_JUDGE_DECISION');
  }
  if (input.assetClass === 'OPTION' && context !== undefined) {
    throw new PredictionJournalError('INVALID_COMMITTEE_JUDGE_DECISION');
  }
}

function validateCommitteeJudgeOutcome(
  outcome: CommitteeJudgeDecisionOutcome,
  decision: CommitteeJudgeDecisionSnapshot,
  now: number,
): void {
  const expectedDisposition = decision.committeeDecision === 'VETO'
    ? 'REJECT'
    : decision.judge?.disposition;
  if (!outcome || !decision.outcomeContext || decision.assetClass !== 'STOCK' ||
      outcome.schemaVersion !== '1.0.0' || outcome.decisionId !== decision.decisionId ||
      outcome.candidateId !== decision.candidateId || outcome.assetClass !== 'STOCK' ||
      outcome.symbol !== decision.symbol || outcome.counterfactual !== true ||
      outcome.committeeDecision !== decision.committeeDecision ||
      outcome.judgeDisposition !== (decision.judge?.disposition ?? null) ||
      outcome.effectiveDisposition !== expectedDisposition ||
      outcome.direction !== decision.outcomeContext.direction ||
      outcome.status !== 'CLOSED' ||
      !['POSITIVE', 'NEUTRAL', 'NEGATIVE'].includes(outcome.outcome) ||
      !finite(outcome.signalTimestamp) || outcome.signalTimestamp !== decision.outcomeContext.signalTimestamp ||
      !finite(outcome.realizedAt) || outcome.realizedAt <= decision.createdAt ||
      !finite(outcome.observedAt) || outcome.observedAt < outcome.realizedAt || outcome.observedAt > now ||
      !finite(outcome.entryFillPrice) || outcome.entryFillPrice <= 0 ||
      !finite(outcome.exitPrice) || outcome.exitPrice <= 0 ||
      !text(outcome.exitReason) || outcome.exitReason.length > 64 ||
      !Number.isInteger(outcome.barsHeld) || outcome.barsHeld < 1 || outcome.barsHeld > 15 ||
      ![outcome.rGross, outcome.costR, outcome.rNet, outcome.mfeR, outcome.maeR].every(finite) ||
      Math.abs(outcome.rNet - (outcome.rGross - outcome.costR)) > 0.0002 ||
      outcome.policyVersion !== 'X1_fixed_v1' ||
      outcome.dataSource !== 'YAHOO_FINANCE_DAILY' ||
      !/^[a-f0-9]{64}$/.test(outcome.dataSha256) ||
      !Number.isSafeInteger(outcome.barsObserved) || outcome.barsObserved < outcome.barsHeld ||
      outcome.barsObserved > 1000 ||
      outcome.labelSource !== 'COMMITTEE_JUDGE_TRIPLE_BARRIER_COUNTERFACTUAL_V1') {
    throw new PredictionJournalError('INVALID_COMMITTEE_JUDGE_OUTCOME');
  }
}

function validateCommitteeJudgeSkip(
  skip: CommitteeJudgeOutcomeSkip,
  decision: CommitteeJudgeDecisionSnapshot,
  now: number,
): void {
  if (!skip || decision.assetClass !== 'STOCK' || !decision.outcomeContext ||
      skip.schemaVersion !== '1.0.0' || skip.decisionId !== decision.decisionId ||
      skip.candidateId !== decision.candidateId || skip.symbol !== decision.symbol ||
      skip.assetClass !== 'STOCK' ||
      !['PRICE_BASIS_MISMATCH', 'MARKET_DATA_UNAVAILABLE'].includes(skip.reason) ||
      skip.policyVersion !== 'X1_fixed_v1' ||
      !finite(skip.skippedAt) || skip.skippedAt <= decision.createdAt || skip.skippedAt > now) {
    throw new PredictionJournalError('INVALID_COMMITTEE_JUDGE_SKIP');
  }
}

function validateCommitteeJudgeAttempt(
  attempt: CommitteeJudgeLabelAttempt,
  decision: CommitteeJudgeDecisionSnapshot,
  previous: CommitteeJudgeLabelAttempt | undefined,
  now: number,
): void {
  if (!attempt || decision.assetClass !== 'STOCK' || !decision.outcomeContext ||
      attempt.schemaVersion !== '1.0.0' || attempt.decisionId !== decision.decisionId ||
      attempt.candidateId !== decision.candidateId || attempt.symbol !== decision.symbol ||
      attempt.reason !== 'HISTORICAL_DATA_UNAVAILABLE' ||
      !Number.isSafeInteger(attempt.attempt) || attempt.attempt !== (previous?.attempt ?? 0) + 1 ||
      attempt.attempt > COMMITTEE_JUDGE_ATTEMPT_POLICY.maxAttempts ||
      !finite(attempt.attemptedAt) || attempt.attemptedAt <= decision.createdAt || attempt.attemptedAt > now ||
      (previous !== undefined &&
        attempt.attemptedAt - previous.attemptedAt < COMMITTEE_JUDGE_ATTEMPT_POLICY.retryBackoffMs)) {
    throw new PredictionJournalError('INVALID_COMMITTEE_JUDGE_ATTEMPT');
  }
}

function validateOutcome(o: PredictionOutcome, p: PredictionSnapshot, now: number): void {
  if (!o || o.assetClass !== p.assetClass) throw new PredictionJournalError('OUTCOME_ASSET_CLASS_MISMATCH');
  if (!finite(o.realizedAt) || !finite(o.observedAt) || o.realizedAt < p.targetAt) throw new PredictionJournalError('OUTCOME_BEFORE_TARGET');
  if (o.observedAt > now || o.realizedAt > o.observedAt || !['POSITIVE', 'NEUTRAL', 'NEGATIVE'].includes(o.outcome) || !text(o.labelSource)) throw new PredictionJournalError('INVALID_OUTCOME');
  if (o.assetClass === 'STOCK') {
    if (!finite(o.totalReturnPct) || (o.benchmarkReturnPct !== undefined && !finite(o.benchmarkReturnPct))) throw new PredictionJournalError('INVALID_OUTCOME');
  } else if (!finite(o.contractReturnPct) || !finite(o.underlyingReturnPct) || !finite(o.entryPremium) || o.entryPremium <= 0 ||
    !finite(o.exitValue) || o.exitValue < 0 || !['CLOSED', 'MARK_TO_MARKET', 'EXPIRED'].includes(o.exitMethod)) {
    throw new PredictionJournalError('INVALID_OUTCOME');
  }
}
export function verifyPredictionJournal(events: PredictionEvent[]) {
  let previous = GENESIS;
  for (let i = 0; i < events.length; i++) {
    const { eventHash, ...body } = events[i];
    if (events[i].sequence !== i + 1 || events[i].prevHash !== previous || hash(canonical(body)) !== eventHash) {
      return { valid: false, length: events.length, headHash: events.at(-1)?.eventHash || GENESIS, brokenAtSequence: events[i].sequence };
    }
    previous = eventHash;
  }
  return { valid: true, length: events.length, headHash: previous, brokenAtSequence: null };
}

/** In-memory reference implementation. Production persistence must use an atomic append-only adapter. */
export class InMemoryPredictionJournal {
  private events: PredictionEvent[] = [];
  private predictions = new Map<string, PredictionSnapshot>();
  private outcomes = new Map<string, PredictionOutcome>();
  private botDecisions = new Map<string, BotDecisionSnapshot>();
  private botDecisionOutcomes = new Map<string, StockBotDecisionOutcome>();
  private committeeJudgeDecisions = new Map<string, CommitteeJudgeDecisionSnapshot>();
  private committeeJudgeOutcomes = new Map<string, CommitteeJudgeDecisionOutcome>();
  private committeeJudgeSkips = new Map<string, CommitteeJudgeOutcomeSkip>();
  private committeeJudgeAttempts = new Map<string, CommitteeJudgeLabelAttempt[]>();
  constructor(private readonly now: () => number = Date.now) {}
  listEvents(): PredictionEvent[] { return structuredClone(this.events); }
  getPrediction(id: string): PredictionSnapshot | null { const p = this.predictions.get(id); return p ? structuredClone(p) : null; }
  getOutcome(id: string): PredictionOutcome | null { const o = this.outcomes.get(id); return o ? structuredClone(o) : null; }
  getBotDecision(id: string): BotDecisionSnapshot | null {
    const decision = this.botDecisions.get(id);
    return decision ? structuredClone(decision) : null;
  }
  listBotDecisions(): BotDecisionSnapshot[] { return structuredClone([...this.botDecisions.values()]); }
  getBotDecisionOutcome(id: string): StockBotDecisionOutcome | null {
    const outcome = this.botDecisionOutcomes.get(id);
    return outcome ? structuredClone(outcome) : null;
  }
  listBotDecisionOutcomes(): StockBotDecisionOutcome[] { return structuredClone([...this.botDecisionOutcomes.values()]); }
  getCommitteeJudgeDecision(id: string): CommitteeJudgeDecisionSnapshot | null {
    const decision = this.committeeJudgeDecisions.get(id);
    return decision ? structuredClone(decision) : null;
  }
  listCommitteeJudgeDecisions(): CommitteeJudgeDecisionSnapshot[] {
    return structuredClone([...this.committeeJudgeDecisions.values()]);
  }
  getCommitteeJudgeOutcome(id: string): CommitteeJudgeDecisionOutcome | null {
    const outcome = this.committeeJudgeOutcomes.get(id);
    return outcome ? structuredClone(outcome) : null;
  }
  listCommitteeJudgeOutcomes(): CommitteeJudgeDecisionOutcome[] {
    return structuredClone([...this.committeeJudgeOutcomes.values()]);
  }
  getCommitteeJudgeSkip(id: string): CommitteeJudgeOutcomeSkip | null {
    const skip = this.committeeJudgeSkips.get(id);
    return skip ? structuredClone(skip) : null;
  }
  listCommitteeJudgeSkips(): CommitteeJudgeOutcomeSkip[] {
    return structuredClone([...this.committeeJudgeSkips.values()]);
  }
  listCommitteeJudgeAttempts(decisionId: string): CommitteeJudgeLabelAttempt[] {
    return structuredClone(this.committeeJudgeAttempts.get(decisionId) ?? []);
  }
  getCommitteeJudgeAttemptCount(decisionId: string): number {
    return this.committeeJudgeAttempts.get(decisionId)?.length ?? 0;
  }
  getLastCommitteeJudgeAttempt(decisionId: string): CommitteeJudgeLabelAttempt | null {
    const last = this.committeeJudgeAttempts.get(decisionId)?.at(-1);
    return last ? structuredClone(last) : null;
  }
  record(input: PredictionSnapshotInput): PredictionSnapshot {
    const now = this.now(); validatePrediction(input, now);
    const inputSha256 = hash(canonical(input));
    const body = { ...structuredClone(input), schemaVersion: '1.0.0' as const, recordedAt: now, inputSha256 };
    const snapshot = { ...body, snapshotSha256: hash(canonical(body)) };
    const old = this.predictions.get(input.predictionId);
    if (old) {
      if (old.inputSha256 === inputSha256) return structuredClone(old);
      throw new PredictionJournalError('PREDICTION_ID_COLLISION');
    }
    this.append({ eventType: 'PREDICTION_RECORDED', prediction: snapshot });
    this.predictions.set(input.predictionId, snapshot);
    return structuredClone(snapshot);
  }
  recordBotDecision(input: BotDecisionSnapshotInput): BotDecisionSnapshot {
    const now = this.now();
    try { validateBotDecision(input, now); }
    catch (error) {
      if (error instanceof PredictionJournalError) throw error;
      throw new PredictionJournalError('INVALID_BOT_DECISION');
    }
    const inputSha256 = hash(canonical(input));
    const body = { ...structuredClone(input), schemaVersion: '1.0.0' as const, recordedAt: now, inputSha256 };
    const snapshot = { ...body, snapshotSha256: hash(canonical(body)) };
    const old = this.botDecisions.get(input.decisionId);
    if (old) {
      if (old.inputSha256 === inputSha256) return structuredClone(old);
      throw new PredictionJournalError('BOT_DECISION_ID_COLLISION');
    }
    this.append({ eventType: 'BOT_DECISION_RECORDED', decision: snapshot });
    this.botDecisions.set(input.decisionId, snapshot);
    return structuredClone(snapshot);
  }
  recordCommitteeJudgeDecision(input: CommitteeJudgeDecisionSnapshotInput): CommitteeJudgeDecisionSnapshot {
    validateCommitteeJudgeDecision(input, this.now());
    const inputSha256 = hash(canonical(input));
    const body = { ...structuredClone(input), schemaVersion: '1.0.0' as const, recordedAt: this.now(), inputSha256 };
    const snapshot = { ...body, snapshotSha256: hash(canonical(body)) };
    const old = this.committeeJudgeDecisions.get(input.decisionId);
    if (old) {
      if (old.inputSha256 === inputSha256) return structuredClone(old);
      throw new PredictionJournalError('COMMITTEE_JUDGE_DECISION_ID_COLLISION');
    }
    this.append({ eventType: 'COMMITTEE_JUDGE_DECISION_RECORDED', decision: snapshot });
    this.committeeJudgeDecisions.set(input.decisionId, snapshot);
    return structuredClone(snapshot);
  }
  /**
   * Records a failed market-data attempt. Repeating it inside the retry backoff
   * is idempotent and returns the stored attempt instead of appending an event,
   * so a caller that retries every pass cannot flood the chain.
   */
  recordCommitteeJudgeLabelAttempt(
    decisionId: string,
    reason: CommitteeJudgeLabelAttemptReason,
    attemptedAt: number = this.now(),
  ): CommitteeJudgeLabelAttempt {
    const decision = this.committeeJudgeDecisions.get(decisionId);
    if (!decision) throw new PredictionJournalError('COMMITTEE_JUDGE_DECISION_NOT_FOUND');
    if (this.committeeJudgeOutcomes.has(decisionId)) throw new PredictionJournalError('COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED');
    if (this.committeeJudgeSkips.has(decisionId)) throw new PredictionJournalError('COMMITTEE_JUDGE_DECISION_SKIPPED');
    const history = this.committeeJudgeAttempts.get(decisionId) ?? [];
    const previous = history.at(-1);
    if (previous && attemptedAt - previous.attemptedAt < COMMITTEE_JUDGE_ATTEMPT_POLICY.retryBackoffMs) {
      return structuredClone(previous);
    }
    const attempt: CommitteeJudgeLabelAttempt = {
      schemaVersion: '1.0.0',
      decisionId,
      candidateId: decision.candidateId,
      symbol: decision.symbol,
      reason,
      attempt: (previous?.attempt ?? 0) + 1,
      attemptedAt,
    };
    validateCommitteeJudgeAttempt(attempt, decision, previous, this.now());
    this.append({ eventType: 'COMMITTEE_JUDGE_LABEL_ATTEMPT_RECORDED', attempt });
    this.committeeJudgeAttempts.set(decisionId, [...history, attempt]);
    return structuredClone(attempt);
  }
  labelCommitteeJudgeOutcome(decisionId: string, outcome: CommitteeJudgeDecisionOutcome): CommitteeJudgeDecisionOutcome {
    const decision = this.committeeJudgeDecisions.get(decisionId);
    if (!decision) throw new PredictionJournalError('COMMITTEE_JUDGE_DECISION_NOT_FOUND');
    // A terminal skip is final: labeling it later would contradict the recorded reasoning.
    if (this.committeeJudgeSkips.has(decisionId)) throw new PredictionJournalError('COMMITTEE_JUDGE_DECISION_SKIPPED');
    validateCommitteeJudgeOutcome(outcome, decision, this.now());
    const old = this.committeeJudgeOutcomes.get(decisionId);
    if (old) {
      if (canonical(old) === canonical(outcome)) return structuredClone(old);
      throw new PredictionJournalError('COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED');
    }
    const value = structuredClone(outcome);
    this.append({ eventType: 'COMMITTEE_JUDGE_OUTCOME_RECORDED', outcome: value });
    this.committeeJudgeOutcomes.set(decisionId, value);
    return structuredClone(value);
  }
  skipCommitteeJudgeOutcome(
    decisionId: string,
    reason: CommitteeJudgeOutcomeSkipReason,
    skippedAt: number = this.now(),
  ): CommitteeJudgeOutcomeSkip {
    const decision = this.committeeJudgeDecisions.get(decisionId);
    if (!decision) throw new PredictionJournalError('COMMITTEE_JUDGE_DECISION_NOT_FOUND');
    if (this.committeeJudgeOutcomes.has(decisionId)) throw new PredictionJournalError('COMMITTEE_JUDGE_OUTCOME_ALREADY_LABELED');
    const skip: CommitteeJudgeOutcomeSkip = {
      schemaVersion: '1.0.0',
      decisionId,
      candidateId: decision.candidateId,
      symbol: decision.symbol,
      assetClass: 'STOCK',
      reason,
      policyVersion: 'X1_fixed_v1',
      skippedAt,
    };
    validateCommitteeJudgeSkip(skip, decision, this.now());
    const old = this.committeeJudgeSkips.get(decisionId);
    if (old) {
      if (canonical(old) === canonical(skip)) return structuredClone(old);
      throw new PredictionJournalError('COMMITTEE_JUDGE_SKIP_CONFLICT');
    }
    this.append({ eventType: 'COMMITTEE_JUDGE_OUTCOME_SKIPPED', skip });
    this.committeeJudgeSkips.set(decisionId, skip);
    return structuredClone(skip);
  }
  labelBotDecisionOutcome(decisionId: string, outcome: StockBotDecisionOutcome): StockBotDecisionOutcome {
    const decision = this.botDecisions.get(decisionId);
    if (!decision) throw new PredictionJournalError('BOT_DECISION_NOT_FOUND');
    validateBotDecisionOutcome(outcome, decision, this.now());
    const old = this.botDecisionOutcomes.get(decisionId);
    if (old) {
      if (canonical(old) === canonical(outcome)) return structuredClone(old);
      throw new PredictionJournalError('BOT_DECISION_OUTCOME_ALREADY_LABELED');
    }
    const value = structuredClone(outcome);
    this.append({ eventType: 'BOT_DECISION_OUTCOME_RECORDED', outcome: value });
    this.botDecisionOutcomes.set(decisionId, value);
    return structuredClone(value);
  }
  label(id: string, outcome: PredictionOutcome): PredictionOutcome {
    const p = this.predictions.get(id);
    if (!p) throw new PredictionJournalError('PREDICTION_NOT_FOUND');
    validateOutcome(outcome, p, this.now());
    const old = this.outcomes.get(id);
    if (old) {
      if (canonical(old) === canonical(outcome)) return structuredClone(old);
      throw new PredictionJournalError('OUTCOME_ALREADY_LABELED');
    }
    const value = structuredClone(outcome);
    this.append({ eventType: 'OUTCOME_LABELED', predictionId: id, outcome: value });
    this.outcomes.set(id, value);
    return structuredClone(value);
  }
  private append(body: PredictionEventBody): void {
    const eventBody = { ...body, sequence: this.events.length + 1, prevHash: this.events.at(-1)?.eventHash || GENESIS };
    this.events.push({ ...eventBody, eventHash: hash(canonical(eventBody)) } as PredictionEvent);
    if (!verifyPredictionJournal(this.events).valid) throw new PredictionJournalError('JOURNAL_CHAIN_INVALID');
  }
}
export type CalibrationReport = { assetClass: PredictionAssetClass; sampleSize: number; brierScore: number; multiclassBrierScore: number; logLoss: number; accuracy: number; meanConfidence: number; reliability: Array<{ bucket: string; count: number; meanPredictedPositive: number; observedPositiveRate: number }> };
/** One-vs-rest positive Brier score; STOCK and OPTION samples are never pooled. */
export function calculateCalibration(records: Array<{ prediction: PredictionSnapshot; outcome: PredictionOutcome }>, assetClass: PredictionAssetClass): CalibrationReport {
  const rows = records.filter(r => r.prediction.assetClass === assetClass && r.outcome.assetClass === assetClass);
  if (rows.some(r => r.outcome.realizedAt < r.prediction.targetAt)) throw new PredictionJournalError('OUTCOME_BEFORE_TARGET');
  const buckets = Array.from({ length: 5 }, (_, i) => ({ bucket: `${i * 20}-${(i + 1) * 20}%`, count: 0, predicted: 0, positive: 0 }));
  let positiveBrier = 0, multiclassBrier = 0, logLoss = 0, correct = 0, confidence = 0;
  const epsilon = 1e-15;
  for (const { prediction, outcome } of rows) {
    const probabilities = prediction.probabilities;
    const actualClass = outcome.outcome.toLowerCase() as keyof PredictionProbabilities;
    const actual = { positive: 0, neutral: 0, negative: 0 };
    actual[actualClass] = 1;
    const predicted = probabilities.positive;
    positiveBrier += (predicted - actual.positive) ** 2;
    multiclassBrier += (probabilities.positive - actual.positive) ** 2 +
      (probabilities.neutral - actual.neutral) ** 2 + (probabilities.negative - actual.negative) ** 2;
    logLoss -= Math.log(Math.max(epsilon, probabilities[actualClass]));
    const predictedClass = (Object.entries(probabilities) as Array<[keyof PredictionProbabilities, number]>)
      .sort((a, b) => b[1] - a[1])[0][0];
    if (predictedClass === actualClass) correct++;
    confidence += prediction.confidence;
    const b = buckets[Math.min(4, Math.floor(predicted * 5))];
    b.count++; b.predicted += predicted; b.positive += actual.positive;
  }
  const n = rows.length;
  return { assetClass, sampleSize: n, brierScore: n ? positiveBrier / n : 0,
    multiclassBrierScore: n ? multiclassBrier / n : 0, logLoss: n ? logLoss / n : 0,
    accuracy: n ? correct / n : 0, meanConfidence: n ? confidence / n : 0,
    reliability: buckets.filter(b => b.count).map(b => ({
      bucket: b.bucket, count: b.count, meanPredictedPositive: b.predicted / b.count, observedPositiveRate: b.positive / b.count,
    })) };
}


export type CalibrationCohort<T> = {
  key: T;
  report: CalibrationReport;
  belowMinimumSample: boolean;
};

export const PREDICTION_ORIGIN_COHORTS = [
  'STOCK_BOT', 'OPTION_BOT', 'WATCHLIST', 'SCANNER', 'CHART', 'MANUAL', 'RESEARCH', 'LEGACY_UNATTRIBUTED',
] as const;
export type PredictionOriginCohort = typeof PREDICTION_ORIGIN_COHORTS[number];
export type StockBenchmarkCalibration = {
  assetClass: 'STOCK';
  sampleSize: number;
  coverage: number;
  meanExcessReturnPct: number | null;
  positiveExcessRate: number | null;
  belowMinimumSample: boolean;
};
export type CohortCalibrationReport =
  | {
      assetClass: 'STOCK';
      overall: CalibrationReport;
      horizonCohorts: Array<CalibrationCohort<string>>;
      originCohorts: Array<CalibrationCohort<PredictionOriginCohort>>;
      benchmark: StockBenchmarkCalibration;
      minimumSampleSize: number;
    }
  | {
      assetClass: 'OPTION';
      overall: CalibrationReport;
      horizonCohorts: Array<CalibrationCohort<string>>;
      originCohorts: Array<CalibrationCohort<PredictionOriginCohort>>;
      exitMethodCohorts: Array<CalibrationCohort<OptionOutcome['exitMethod']>>;
      minimumSampleSize: number;
    };

const HORIZON_BANDS = [
  { key: '0-1d', maxDays: 1 },
  { key: '1-7d', maxDays: 7 },
  { key: '7-30d', maxDays: 30 },
  { key: '30-90d', maxDays: 90 },
  { key: '90d+', maxDays: Number.POSITIVE_INFINITY },
] as const;
function horizonBand(prediction: PredictionSnapshot): string {
  const days = (prediction.targetAt - prediction.createdAt) / 86_400_000;
  return HORIZON_BANDS.find(band => days <= band.maxDays)!.key;
}

/**
 * Evaluates calibration within disjoint research cohorts. The minimum sample
 * threshold is an operational warning only, not a statistical guarantee.
 * STOCK and OPTION records are filtered independently and never pooled.
 */
export function calculateCohortCalibration(
  records: Array<{ prediction: PredictionSnapshot; outcome: PredictionOutcome }>,
  assetClass: 'STOCK',
  minimumSampleSize?: number,
): Extract<CohortCalibrationReport, { assetClass: 'STOCK' }>;
export function calculateCohortCalibration(
  records: Array<{ prediction: PredictionSnapshot; outcome: PredictionOutcome }>,
  assetClass: 'OPTION',
  minimumSampleSize?: number,
): Extract<CohortCalibrationReport, { assetClass: 'OPTION' }>;
export function calculateCohortCalibration(
  records: Array<{ prediction: PredictionSnapshot; outcome: PredictionOutcome }>,
  assetClass: PredictionAssetClass,
  minimumSampleSize = 30,
): CohortCalibrationReport {
  if (!Number.isInteger(minimumSampleSize) || minimumSampleSize < 1) {
    throw new RangeError('minimumSampleSize must be a positive integer');
  }
  const rows = records.filter(row =>
    row.prediction.assetClass === assetClass && row.outcome.assetClass === assetClass);
  const overall = calculateCalibration(rows, assetClass);
  const cohort = <T,>(key: T, members: Array<{ prediction: PredictionSnapshot; outcome: PredictionOutcome }>): CalibrationCohort<T> => {
    const report = calculateCalibration(members, assetClass);
    return { key, report, belowMinimumSample: report.sampleSize < minimumSampleSize };
  };
  const horizonCohorts = HORIZON_BANDS.map(band => cohort(
    band.key,
    rows.filter(row => horizonBand(row.prediction) === band.key),
  ));
  // Fixed, mutually exclusive origin cohorts preserve a visible legacy bucket
  // and never expose internal source/run identifiers in the aggregate report.
  const originCohorts = PREDICTION_ORIGIN_COHORTS.map(kind => cohort(
    kind,
    rows.filter(row => (row.prediction.origin?.kind ?? 'LEGACY_UNATTRIBUTED') === kind),
  ));
  if (assetClass === 'STOCK') {
    const stockRows = rows.filter((row): row is { prediction: PredictionSnapshot; outcome: StockOutcome } =>
      row.outcome.assetClass === 'STOCK' && row.prediction.assetClass === 'STOCK');
    const benchmarkRows = stockRows.filter(row => row.outcome.benchmarkReturnPct !== undefined);
    const excessReturns = benchmarkRows.map(row => row.outcome.totalReturnPct - row.outcome.benchmarkReturnPct!);
    const n = excessReturns.length;
    return {
      assetClass, overall, horizonCohorts, originCohorts,
      benchmark: {
        assetClass: 'STOCK', sampleSize: n,
        coverage: stockRows.length ? n / stockRows.length : 0,
        meanExcessReturnPct: n ? excessReturns.reduce((sum, value) => sum + value, 0) / n : null,
        positiveExcessRate: n ? excessReturns.filter(value => value > 0).length / n : null,
        belowMinimumSample: n < minimumSampleSize,
      },
      minimumSampleSize,
    };
  }
  const optionRows = rows.filter((row): row is { prediction: PredictionSnapshot; outcome: OptionOutcome } =>
    row.outcome.assetClass === 'OPTION' && row.prediction.assetClass === 'OPTION');
  const exitMethods: OptionOutcome['exitMethod'][] = ['CLOSED', 'MARK_TO_MARKET', 'EXPIRED'];
  return {
    assetClass, overall, horizonCohorts, originCohorts,
    exitMethodCohorts: exitMethods.map(method => cohort(method, optionRows.filter(row => row.outcome.exitMethod === method))),
    minimumSampleSize,
  };
}


export type ProportionConfidenceInterval = { lower: number; upper: number };
export type CalibrationUncertaintyReport = {
  assetClass: PredictionAssetClass;
  sampleSize: number;
  confidenceLevel: 0.95;
  accuracy: ProportionConfidenceInterval | null;
  positiveOutcomeRate: ProportionConfidenceInterval | null;
  reliability: Array<{
    bucket: string;
    sampleSize: number;
    observedPositiveRate: number;
    confidenceInterval: ProportionConfidenceInterval;
  }>;
  /** STOCK-only: probability that the realized return exceeded its benchmark. */
  benchmarkPositiveExcessRate?: ProportionConfidenceInterval | null;
};

const WILSON_Z_95 = 1.959963984540054;

/** Two-sided 95% Wilson score interval for a binomial proportion. */
function wilsonInterval(successes: number, sampleSize: number): ProportionConfidenceInterval | null {
  if (!Number.isInteger(successes) || !Number.isInteger(sampleSize) ||
      sampleSize < 0 || successes < 0 || successes > sampleSize) {
    throw new RangeError('Wilson interval requires integer counts with 0 <= successes <= sampleSize');
  }
  if (sampleSize === 0) return null;
  const z2 = WILSON_Z_95 ** 2;
  const p = successes / sampleSize;
  const denominator = 1 + z2 / sampleSize;
  const center = (p + z2 / (2 * sampleSize)) / denominator;
  const margin = WILSON_Z_95 * Math.sqrt((p * (1 - p) / sampleSize) + z2 / (4 * sampleSize ** 2)) / denominator;
  return { lower: Math.max(0, center - margin), upper: Math.min(1, center + margin) };
}

/**
 * Adds sampling uncertainty for observed proportions without implying that
 * confidence intervals establish predictive edge or calibration quality.
 * Intervals are two-sided 95% Wilson score intervals; empty samples are null.
 */
export function calculateCalibrationUncertainty(
  records: Array<{ prediction: PredictionSnapshot; outcome: PredictionOutcome }>,
  assetClass: PredictionAssetClass,
): CalibrationUncertaintyReport {
  const rows = records.filter(row =>
    row.prediction.assetClass === assetClass && row.outcome.assetClass === assetClass);
  let correct = 0;
  let positive = 0;
  const reliabilityCounts = new Map<string, { count: number; positive: number }>();
  let benchmarkCount = 0;
  let benchmarkPositive = 0;
  for (const { prediction, outcome } of rows) {
    const probabilities = prediction.probabilities;
    const predictedClass = (Object.entries(probabilities) as Array<[keyof PredictionProbabilities, number]>)
      .sort((a, b) => b[1] - a[1])[0][0];
    const actualClass = outcome.outcome.toLowerCase();
    if (predictedClass === actualClass) correct++;
    if (actualClass === 'positive') positive++;
    const bucket = `${Math.min(4, Math.floor(probabilities.positive * 5)) * 20}-${(Math.min(4, Math.floor(probabilities.positive * 5)) + 1) * 20}%`;
    const current = reliabilityCounts.get(bucket) || { count: 0, positive: 0 };
    current.count++;
    if (actualClass === 'positive') current.positive++;
    reliabilityCounts.set(bucket, current);
    if (assetClass === 'STOCK') {
      const stockOutcome = outcome as StockOutcome;
      if (stockOutcome.benchmarkReturnPct !== undefined) {
        benchmarkCount++;
        if (stockOutcome.totalReturnPct > stockOutcome.benchmarkReturnPct) benchmarkPositive++;
      }
    }
  }
  return {
    assetClass,
    sampleSize: rows.length,
    confidenceLevel: 0.95,
    accuracy: wilsonInterval(correct, rows.length),
    positiveOutcomeRate: wilsonInterval(positive, rows.length),
    reliability: [...reliabilityCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([bucket, value]) => ({
      bucket, sampleSize: value.count, observedPositiveRate: value.positive / value.count,
      confidenceInterval: wilsonInterval(value.positive, value.count)!,
    })),
    ...(assetClass === 'STOCK'
      ? { benchmarkPositiveExcessRate: wilsonInterval(benchmarkPositive, benchmarkCount) }
      : {}),
  };
}


export type WalkForwardPeriod = { startAt: number; endAt: number };
export type WalkForwardFold = {
  foldId: string;
  train: WalkForwardPeriod;
  calibration: WalkForwardPeriod;
  test: WalkForwardPeriod;
  evaluationAsOf: number;
  embargoMs?: number;
};
export type WalkForwardSegmentReport = {
  period: WalkForwardPeriod;
  assignedSampleSize: number;
  eligibleSampleSize: number;
  purgedSampleSize: number;
  calibration: CalibrationReport | null;
  uncertainty: CalibrationUncertaintyReport | null;
};
export type WalkForwardFoldReport = {
  foldId: string;
  assetClass: PredictionAssetClass;
  train: WalkForwardSegmentReport;
  calibration: WalkForwardSegmentReport;
  test: WalkForwardSegmentReport;
};

/**
 * Evaluates strictly chronological train/calibration/test windows.
 * Training labels must be observable before calibration begins; calibration
 * labels before test begins; test labels by evaluationAsOf. Embargo is applied
 * at each boundary to purge overlapping/late observations. Training metrics
 * are intentionally omitted to avoid presenting in-sample fit as validation.
 */
export function calculateWalkForwardCalibration(
  records: Array<{ prediction: PredictionSnapshot; outcome: PredictionOutcome }>,
  assetClass: PredictionAssetClass,
  folds: WalkForwardFold[],
): WalkForwardFoldReport[] {
  if (!Array.isArray(folds) || !folds.length) throw new RangeError('At least one walk-forward fold is required');
  const ids = new Set<string>();
  const rows = records.filter(row =>
    row.prediction.assetClass === assetClass && row.outcome.assetClass === assetClass);
  const validatePeriod = (period: WalkForwardPeriod): void => {
    if (!period || !finite(period.startAt) || !finite(period.endAt) ||
        period.startAt <= 0 || period.endAt <= period.startAt) {
      throw new RangeError('Walk-forward periods require finite startAt < endAt');
    }
  };
  return folds.map(fold => {
    if (!fold || !text(fold.foldId) || ids.has(fold.foldId) || !finite(fold.evaluationAsOf)) {
      throw new RangeError('Walk-forward fold requires a unique ID and finite evaluationAsOf');
    }
    ids.add(fold.foldId);
    validatePeriod(fold.train);
    validatePeriod(fold.calibration);
    validatePeriod(fold.test);
    const embargoMs = fold.embargoMs ?? 0;
    if (!finite(embargoMs) || embargoMs < 0 ||
        fold.train.endAt > fold.calibration.startAt ||
        fold.calibration.endAt > fold.test.startAt ||
        fold.test.endAt > fold.evaluationAsOf) {
      throw new RangeError('Walk-forward windows must be chronological and embargo must be non-negative');
    }
    const segment = (
      period: WalkForwardPeriod,
      maturityCutoff: number,
      includeMetrics: boolean,
    ): WalkForwardSegmentReport => {
      const assigned = rows.filter(row =>
        row.prediction.createdAt >= period.startAt && row.prediction.createdAt < period.endAt);
      if (assigned.some(row => row.outcome.realizedAt < row.prediction.targetAt)) {
        throw new PredictionJournalError('OUTCOME_BEFORE_TARGET');
      }
      const eligible = assigned.filter(row => row.outcome.observedAt <= maturityCutoff);
      return {
        period: { ...period },
        assignedSampleSize: assigned.length,
        eligibleSampleSize: eligible.length,
        purgedSampleSize: assigned.length - eligible.length,
        calibration: includeMetrics && eligible.length ? calculateCalibration(eligible, assetClass) : null,
        uncertainty: includeMetrics && eligible.length ? calculateCalibrationUncertainty(eligible, assetClass) : null,
      };
    };
    return {
      foldId: fold.foldId,
      assetClass,
      train: segment(fold.train, fold.calibration.startAt - embargoMs, false),
      calibration: segment(fold.calibration, fold.test.startAt - embargoMs, true),
      test: segment(fold.test, fold.evaluationAsOf, true),
    };
  });
}


export type WalkForwardAggregateReport = {
  assetClass: PredictionAssetClass;
  foldCount: number;
  testSampleSize: number;
  belowMinimumSample: boolean;
  weightedMeanAccuracy: number | null;
  weightedMeanMulticlassBrierScore: number | null;
  weightedMeanLogLoss: number | null;
  accuracyFoldStdDev: number | null;
  multiclassBrierFoldStdDev: number | null;
  folds: Array<{ foldId: string; testSampleSize: number; accuracy: number | null; multiclassBrierScore: number | null; logLoss: number | null }>;
  degradation: TemporalDegradationAssessment;
};

export type TemporalDegradationAssessment = {
  status: 'INSUFFICIENT_DATA' | 'NO_CLEAR_DEGRADATION' | 'POTENTIAL_DEGRADATION';
  baselineFoldCount: number;
  baselineSampleSize: number;
  latestFoldId: string | null;
  latestSampleSize: number;
  accuracyDelta: number | null;
  multiclassBrierDelta: number | null;
  logLossDelta: number | null;
  triggeredBy: Array<'ACCURACY_DROP' | 'BRIER_INCREASE' | 'LOG_LOSS_INCREASE'>;
};

/**
 * Compares the latest chronological test fold with the sample-weighted prior-fold baseline.
 * Thresholds are deliberately conservative operational heuristics, not hypothesis tests.
 */
export function assessTemporalDegradation(
  folds: WalkForwardAggregateReport['folds'],
  minimumSampleSize = 30,
): TemporalDegradationAssessment {
  if (!Number.isInteger(minimumSampleSize) || minimumSampleSize < 1) {
    throw new RangeError('minimumSampleSize must be a positive integer');
  }
  if (!Array.isArray(folds) || folds.some(fold => !fold || !text(fold.foldId) ||
      !Number.isInteger(fold.testSampleSize) || fold.testSampleSize < 0 ||
      [fold.accuracy, fold.multiclassBrierScore, fold.logLoss].some(value => value !== null && !finite(value)))) {
    throw new RangeError('Temporal degradation folds contain invalid metrics');
  }
  const latest = folds.at(-1);
  const baseline = folds.slice(0, -1).filter(fold => fold.testSampleSize > 0 &&
    fold.accuracy !== null && fold.multiclassBrierScore !== null && fold.logLoss !== null);
  const baselineSampleSize = baseline.reduce((sum, fold) => sum + fold.testSampleSize, 0);
  const latestSampleSize = latest?.testSampleSize ?? 0;
  const weighted = (key: 'accuracy' | 'multiclassBrierScore' | 'logLoss'): number | null => {
    if (!baselineSampleSize) return null;
    return baseline.reduce((sum, fold) => sum + (fold[key] as number) * fold.testSampleSize, 0) / baselineSampleSize;
  };
  const latestHasMetrics = !!latest && latest.testSampleSize > 0 && latest.accuracy !== null &&
    latest.multiclassBrierScore !== null && latest.logLoss !== null;
  const baselineAccuracy = weighted('accuracy');
  const baselineBrier = weighted('multiclassBrierScore');
  const baselineLogLoss = weighted('logLoss');
  const accuracyDelta = latestHasMetrics && baselineAccuracy !== null ? latest!.accuracy! - baselineAccuracy : null;
  const multiclassBrierDelta = latestHasMetrics && baselineBrier !== null ? latest!.multiclassBrierScore! - baselineBrier : null;
  const logLossDelta = latestHasMetrics && baselineLogLoss !== null ? latest!.logLoss! - baselineLogLoss : null;
  const enoughData = baselineSampleSize >= minimumSampleSize && latestSampleSize >= minimumSampleSize && latestHasMetrics;
  const triggeredBy: TemporalDegradationAssessment['triggeredBy'] = [];
  if (enoughData) {
    if (accuracyDelta !== null && accuracyDelta <= -0.10) triggeredBy.push('ACCURACY_DROP');
    if (multiclassBrierDelta !== null && multiclassBrierDelta >= 0.05) triggeredBy.push('BRIER_INCREASE');
    if (logLossDelta !== null && logLossDelta >= 0.10) triggeredBy.push('LOG_LOSS_INCREASE');
  }
  return {
    status: !enoughData ? 'INSUFFICIENT_DATA' : triggeredBy.length ? 'POTENTIAL_DEGRADATION' : 'NO_CLEAR_DEGRADATION',
    baselineFoldCount: baseline.length, baselineSampleSize, latestFoldId: latest?.foldId ?? null,
    latestSampleSize, accuracyDelta, multiclassBrierDelta, logLossDelta, triggeredBy,
  };
}

/**
 * Summarizes independent, non-overlapping test folds. Metrics are weighted
 * by eligible test sample size; dispersion is the population SD across fold
 * metrics (unweighted). Overlapping test windows are rejected to prevent
 * silently double-counting the same predictions in aggregate statistics.
 */
export function summarizeWalkForwardCalibration(
  reports: WalkForwardFoldReport[],
  minimumSampleSize = 30,
): WalkForwardAggregateReport {
  if (!Array.isArray(reports) || !reports.length) throw new RangeError('At least one walk-forward report is required');
  if (!Number.isInteger(minimumSampleSize) || minimumSampleSize < 1) {
    throw new RangeError('minimumSampleSize must be a positive integer');
  }
  const assetClass = reports[0].assetClass;
  const ids = new Set<string>();
  const ordered = [...reports].sort((a, b) => a.test.period.startAt - b.test.period.startAt);
  for (let i = 0; i < ordered.length; i++) {
    const report = ordered[i];
    if (report.assetClass !== assetClass || !text(report.foldId) || ids.has(report.foldId)) {
      throw new RangeError('Walk-forward reports must have one asset class and unique fold IDs');
    }
    ids.add(report.foldId);
    if (i > 0 && ordered[i - 1].test.period.endAt > report.test.period.startAt) {
      throw new RangeError('Test windows must not overlap when aggregating folds');
    }
  }
  const folds = ordered.map(report => {
    const calibration = report.test.calibration;
    const sampleSize = calibration?.sampleSize ?? 0;
    return {
      foldId: report.foldId,
      testSampleSize: sampleSize,
      accuracy: sampleSize ? calibration!.accuracy : null,
      multiclassBrierScore: sampleSize ? calibration!.multiclassBrierScore : null,
      logLoss: sampleSize ? calibration!.logLoss : null,
    };
  });
  const total = folds.reduce((sum, fold) => sum + fold.testSampleSize, 0);
  const weighted = (key: 'accuracy' | 'multiclassBrierScore' | 'logLoss'): number | null => {
    if (!total) return null;
    return folds.reduce((sum, fold) =>
      sum + (fold[key] ?? 0) * fold.testSampleSize, 0) / total;
  };
  const deviation = (key: 'accuracy' | 'multiclassBrierScore'): number | null => {
    const measured = folds.filter(fold => fold[key] !== null);
    if (!measured.length) return null;
    const mean = measured.reduce((sum, fold) => sum + (fold[key] as number), 0) / measured.length;
    return Math.sqrt(measured.reduce((sum, fold) => sum + ((fold[key] as number) - mean) ** 2, 0) / measured.length);
  };
  return {
    assetClass,
    foldCount: reports.length,
    testSampleSize: total,
    belowMinimumSample: total < minimumSampleSize,
    weightedMeanAccuracy: weighted('accuracy'),
    weightedMeanMulticlassBrierScore: weighted('multiclassBrierScore'),
    weightedMeanLogLoss: weighted('logLoss'),
    accuracyFoldStdDev: deviation('accuracy'),
    multiclassBrierFoldStdDev: deviation('multiclassBrierScore'),
    folds,
    degradation: assessTemporalDegradation(folds, minimumSampleSize),
  };
}
