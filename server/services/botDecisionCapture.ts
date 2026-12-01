import { createHash } from 'node:crypto';
import type { BotDecisionSnapshotInput, PredictionAssetClass } from './predictionJournal.ts';
import { digestShadowInput, type ShadowInputManifest } from './shadowInputManifest.ts';

type BotId = 'STOCK_BOT' | 'OPTION_BOT';

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeReason(value: unknown, fallback: string): string[] {
  const values = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const normalized = values
    .map(item => String(item ?? '').trim().slice(0, 240))
    .filter(Boolean)
    .slice(0, 50);
  return normalized.length ? normalized : [fallback];
}

function normalizeSide(value: unknown): 'BUY' | 'SELL' | undefined {
  const side = String(value ?? '').trim().toUpperCase();
  return side === 'BUY' || side === 'SELL' ? side : undefined;
}

function normalizeQuantity(value: unknown): number | undefined {
  const quantity = Number(value);
  return Number.isFinite(quantity) && quantity > 0 ? quantity : undefined;
}

function stockOutcomeContext(
  value: unknown,
  createdAt: number,
): BotDecisionSnapshotInput['outcomeContext'] {
  if (!isRecord(value)) return undefined;
  const signalTimestamp = Number(value.signalTimestamp);
  const entryReferencePrice = Number(value.signalPrice);
  const stopPrice = Number(value.stopLoss);
  const atr = Number(value.atr14);
  const signalDate = String(value.signalDate || '');
  if (!Number.isSafeInteger(signalTimestamp) || signalTimestamp <= 0 ||
      signalTimestamp > createdAt || !/^\\d{4}-\\d{2}-\\d{2}$/.test(signalDate) ||
      !Number.isFinite(entryReferencePrice) || entryReferencePrice <= 0 ||
      !Number.isFinite(stopPrice) || stopPrice <= 0 || stopPrice >= entryReferencePrice ||
      !Number.isFinite(atr) || atr <= 0) return undefined;
  return {
    schemaVersion: '1.0.0',
    assetClass: 'STOCK',
    signalTimestamp,
    signalDate,
    direction: 'long',
    entryReferencePrice,
    stopPrice,
    atr,
    policyVersion: 'X1_fixed_v1',
  };
}

function validateShadowResult(assetClass: PredictionAssetClass, result: unknown, runId: string) {
  if (!isRecord(result) || result.status !== 'EVALUATED' || result.assetClass !== assetClass ||
      !isRecord(result.execution) || result.execution.ordersSubmitted !== 0 ||
      result.execution.brokerSideEffects !== false || !isRecord(result.inputManifest)) {
    return null;
  }
  const manifest = result.inputManifest as ShadowInputManifest;
  if (manifest.schemaVersion !== 1 || manifest.assetClass !== assetClass ||
      !String(manifest.strategyVersion || '').trim() ||
      !Number.isFinite(Date.parse(manifest.capturedAt)) ||
      !/^[a-f0-9]{64}$/.test(manifest.configDigest) ||
      !/^[a-f0-9]{64}$/.test(manifest.brokerSnapshotDigest) ||
      !/^[a-f0-9]{64}$/.test(manifest.marketDataDigest) ||
      !/^[a-f0-9]{64}$/.test(manifest.marketHealthDigest) ||
      result.source !== manifest.strategyVersion ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(runId)) {
    return null;
  }
  const createdAt = Date.parse(String(result.completedAt || manifest.capturedAt));
  if (!Number.isFinite(createdAt) || createdAt <= 0) return null;
  const risk = result.risk;
  if (!isRecord(risk) || !['OK', 'CAUTION', 'HALTED', 'DATA_INVALID'].includes(risk.status) ||
      typeof risk.allowNewEntries !== 'boolean' || !Number.isFinite(Number(risk.equity)) ||
      Number(risk.equity) < 0) return null;
  const sourceId = digestShadowInput(manifest);
  const sourceRefs = [
    `shadow-manifest:${sourceId}`,
    `shadow-config:${manifest.configDigest}`,
    `shadow-broker:${manifest.brokerSnapshotDigest}`,
    `shadow-market:${manifest.marketDataDigest}`,
    `shadow-market-health:${manifest.marketHealthDigest}`,
  ];
  return {
    manifest,
    createdAt,
    sourceRefs,
    risk: {
      status: risk.status as 'OK' | 'CAUTION' | 'HALTED' | 'DATA_INVALID',
      allowNewEntries: risk.allowNewEntries,
      equity: Number(risk.equity),
      reasons: safeReason(risk.reasons, 'NO_GLOBAL_RISK_VETO'),
    },
  };
}

function buildDecision(input: {
  botId: BotId;
  assetClass: PredictionAssetClass;
  runId: string;
  strategyId: string;
  symbol: string;
  contractId?: string;
  createdAt: number;
  decisionType: 'ENTRY_PROPOSAL' | 'ENTRY_BLOCKED';
  disposition: 'APPROVE' | 'REJECT';
  action?: 'BUY' | 'SELL';
  quantity?: number;
  candidate: unknown;
  outcomeContext?: BotDecisionSnapshotInput['outcomeContext'];
  reasonCodes: string[];
  sourceRefs: string[];
  risk: BotDecisionSnapshotInput['risk'];
  manifest: ShadowInputManifest;
}): BotDecisionSnapshotInput {
  const candidateId = sha256([
    input.botId, input.runId, input.symbol, input.contractId || '',
    input.decisionType, input.action || '',
  ].join('|'));
  const decisionId = sha256(`${input.botId}|${input.runId}|${candidateId}`);
  return {
    decisionId,
    botId: input.botId,
    assetClass: input.assetClass,
    runId: input.runId,
    candidateId,
    strategyId: input.strategyId,
    symbol: input.symbol,
    ...(input.contractId ? { contractId: input.contractId } : {}),
    createdAt: input.createdAt,
    decisionType: input.decisionType,
    disposition: input.disposition,
    ...(input.action && input.quantity ? { action: input.action, quantity: input.quantity } : {}),
    candidateSha256: digestShadowInput(input.candidate),
    ...(input.outcomeContext ? { outcomeContext: input.outcomeContext } : {}),
    reasonCodes: safeReason(input.reasonCodes, input.disposition === 'APPROVE' ? 'ENTRY_RULES_SATISFIED' : 'ENTRY_BLOCKED'),
    sourceRefs: input.sourceRefs,
    risk: input.risk,
    evidence: {
      strategyVersion: input.manifest.strategyVersion,
      capturedAt: input.manifest.capturedAt,
      inputDigest: digestShadowInput(input.manifest),
      configDigest: input.manifest.configDigest,
      brokerSnapshotDigest: input.manifest.brokerSnapshotDigest,
      marketDataDigest: input.manifest.marketDataDigest,
      marketHealthDigest: input.manifest.marketHealthDigest,
    },
  };
}

/**
 * Converts only completed, read-only server shadow decisions into immutable
 * decision records. These are operational decisions, not probabilistic forecasts,
 * and must never be mixed into prediction calibration.
 */
export function buildBotDecisionCaptureInputs(
  assetClass: PredictionAssetClass,
  result: unknown,
  runId: string,
): BotDecisionSnapshotInput[] {
  const context = validateShadowResult(assetClass, result, runId);
  if (!context || !isRecord(result) || !isRecord(result.decisions)) return [];
  const decisions = result.decisions;
  const botId: BotId = assetClass === 'STOCK' ? 'STOCK_BOT' : 'OPTION_BOT';
  const strategyId = context.manifest.strategyVersion;
  const captured: BotDecisionSnapshotInput[] = [];
  const addBlocked = (
    candidate: unknown,
    rawSymbol: unknown,
    rawReason: unknown,
    contractId?: string,
  ) => {
    const symbol = String(rawSymbol || '').trim().toUpperCase();
    if (!/^[A-Z0-9._-]{1,24}$/.test(symbol)) return;
    captured.push(buildDecision({
      botId, assetClass, runId, strategyId, symbol,
      ...(contractId ? { contractId } : {}),
      createdAt: context.createdAt,
      decisionType: 'ENTRY_BLOCKED',
      disposition: 'REJECT',
      candidate,
      ...(assetClass === 'STOCK' ? { outcomeContext: stockOutcomeContext(candidate, context.createdAt) } : {}),
      reasonCodes: safeReason(rawReason, 'ENTRY_RISK_GATE_BLOCKED'),
      sourceRefs: context.sourceRefs,
      risk: context.risk,
      manifest: context.manifest,
    }));
  };

  if (assetClass === 'STOCK') {
    for (const candidate of Array.isArray(decisions.ordersToPlace) ? decisions.ordersToPlace : []) {
      if (!isRecord(candidate)) continue;
      const symbol = String(candidate.symbol || candidate.ticker || '').trim().toUpperCase();
      const action = normalizeSide(candidate.side || candidate.action);
      const quantity = normalizeQuantity(candidate.qty ?? candidate.quantity ?? candidate.shares);
      if (!/^[A-Z0-9._-]{1,24}$/.test(symbol) || !action || !quantity) continue;
      captured.push(buildDecision({
        botId, assetClass, runId, strategyId, symbol, createdAt: context.createdAt,
        decisionType: 'ENTRY_PROPOSAL', disposition: 'APPROVE', action, quantity,
        candidate, outcomeContext: stockOutcomeContext(candidate, context.createdAt),
        reasonCodes: safeReason(candidate.reasonCodes, 'STOCK_ENTRY_RULES_SATISFIED'),
        sourceRefs: context.sourceRefs, risk: context.risk, manifest: context.manifest,
      }));
    }
    for (const blocked of Array.isArray(decisions.skippedByRiskGates) ? decisions.skippedByRiskGates : []) {
      if (!isRecord(blocked)) continue;
      addBlocked(blocked, blocked.symbol || blocked.ticker, blocked.reason || blocked.reasons || blocked.gate);
    }
  } else {
    for (const candidate of Array.isArray(decisions.candidateEntries) ? decisions.candidateEntries : []) {
      if (!isRecord(candidate)) continue;
      const contractId = String(candidate.symbol || '').trim().toUpperCase();
      const underlying = String(candidate.underlying || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{1,6}\d{6}[CP]\d{8}$/.test(contractId) ||
          !/^[A-Z][A-Z0-9.-]{0,9}$/.test(underlying)) continue;
      captured.push(buildDecision({
        botId, assetClass, runId, strategyId, symbol: underlying, contractId,
        createdAt: context.createdAt, decisionType: 'ENTRY_PROPOSAL',
        disposition: 'APPROVE', action: 'SELL', quantity: 1,
        candidate, reasonCodes: ['OPTION_SHORT_PUT_ENTRY_CANDIDATE'],
        sourceRefs: context.sourceRefs, risk: context.risk, manifest: context.manifest,
      }));
    }
    for (const blocked of Array.isArray(decisions.skippedByRiskGates) ? decisions.skippedByRiskGates : []) {
      if (!isRecord(blocked)) continue;
      const contractId = String(blocked.symbol || '').trim().toUpperCase();
      const match = contractId.match(/^([A-Z0-9]{1,6})\d{6}[CP]\d{8}$/);
      if (!match) continue;
      addBlocked(blocked, match[1], blocked.reason || blocked.gate, contractId);
    }
  }
  return captured;
}
