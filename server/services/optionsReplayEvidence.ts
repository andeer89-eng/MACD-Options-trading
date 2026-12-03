import {
  buildOptionsHistoricalReplay,
  type OptionsReplayEntrySide,
  type OptionsReplayIneligibilityReason,
  type OptionsReplayPolicyInput,
  type OptionsReplayQuote,
  type OptionsReplayResult,
} from '../../src/utils/optionsHistoricalReplay.ts';
import type {
  CanonicalOpraContractSnapshot,
  OpraUniverseSessionRecord,
} from './opraSnapshotRecorder.ts';

/**
 * Point-in-time replay over persisted OPRA session snapshots.
 *
 * A quote is eligible only when it was captured at or before the requested
 * instant (inside a bounded freshness window). The replay never looks ahead to
 * a later capture and never substitutes a bar close for a missing quote.
 */

export const OPTIONS_REPLAY_EVIDENCE_SCHEMA_VERSION = '1.0.0' as const;
export const DEFAULT_OPTIONS_REPLAY_MAX_CAPTURE_DISTANCE_MS = 15 * 60_000;

export type OptionsReplayEvidenceFailureReason =
  | OptionsReplayIneligibilityReason
  | 'ENTRY_QUOTE_UNAVAILABLE'
  | 'EXIT_QUOTE_UNAVAILABLE'
  | 'HISTORY_WINDOW_EXHAUSTED';

export interface OptionsReplayEvidenceRequest {
  occSymbol: string;
  entrySide: OptionsReplayEntrySide;
  entryAtMs: number;
  exitAtMs: number;
  contracts: number;
  policy?: Omit<OptionsReplayPolicyInput, 'contracts'>;
  maxCaptureDistanceMs?: number;
}

export interface OptionsReplayEvidenceReference {
  recordId: string;
  sessionSlot: string;
  capturedAt: string;
  quoteTimestamp: string | null;
  feed: 'opra' | 'indicative';
  quoteStatus: string;
  quoteAgeMs: number | null;
  bid: number | null;
  ask: number | null;
  bidSize: number;
  askSize: number;
}

export interface OptionsReplayEvidenceResult {
  schemaVersion: typeof OPTIONS_REPLAY_EVIDENCE_SCHEMA_VERSION;
  occSymbol: string;
  status: 'FILLED' | 'INELIGIBLE';
  failureReason: OptionsReplayEvidenceFailureReason | null;
  replay: OptionsReplayResult | null;
  entryEvidence: OptionsReplayEvidenceReference | null;
  exitEvidence: OptionsReplayEvidenceReference | null;
  recordsScanned: number;
  maxCaptureDistanceMs: number;
  readOnly: true;
  executionEligible: false;
}

interface SelectedQuote {
  capturedAtMs: number;
  record: OpraUniverseSessionRecord;
  contract: CanonicalOpraContractSnapshot;
}

type SelectionResult = SelectedQuote | { reason: OptionsReplayEvidenceFailureReason };

function toEvidenceReference(selection: SelectedQuote): OptionsReplayEvidenceReference {
  const { record, contract } = selection;
  return {
    recordId: record.recordId,
    sessionSlot: record.sessionSlot,
    capturedAt: record.capturedAt,
    quoteTimestamp: contract.quoteTimestamp,
    feed: contract.feed,
    quoteStatus: contract.quoteStatus,
    quoteAgeMs: contract.quoteAgeMs,
    bid: contract.bidPrice,
    ask: contract.askPrice,
    bidSize: contract.bidSize,
    askSize: contract.askSize,
  };
}

function toReplayQuote(selection: SelectedQuote): OptionsReplayQuote {
  const { contract } = selection;
  return {
    timestampMs: selection.capturedAtMs,
    bid: contract.bidPrice,
    ask: contract.askPrice,
    bidSize: contract.bidSize,
    askSize: contract.askSize,
    feed: contract.feed,
    quoteStatus: contract.quoteStatus,
    quoteAgeMs: contract.quoteAgeMs,
  };
}

function selectPointInTimeQuote(params: {
  records: OpraUniverseSessionRecord[];
  occSymbol: string;
  targetMs: number;
  toleranceMs: number;
  missingReason: OptionsReplayEvidenceFailureReason;
}): SelectionResult {
  const ordered = [...params.records]
    .map(record => ({ record, capturedAtMs: Date.parse(record.capturedAt) }))
    .filter(entry => Number.isFinite(entry.capturedAtMs))
    .sort((a, b) => a.capturedAtMs - b.capturedAtMs);

  let selected: SelectedQuote | null = null;
  for (const entry of ordered) {
    if (entry.capturedAtMs > params.targetMs) continue;
    if (params.targetMs - entry.capturedAtMs > params.toleranceMs) continue;
    const contract = entry.record.contracts.find(item => item.occSymbol === params.occSymbol);
    if (!contract) continue;
    if (!selected || entry.capturedAtMs >= selected.capturedAtMs) {
      selected = { capturedAtMs: entry.capturedAtMs, record: entry.record, contract };
    }
  }
  if (selected) return selected;

  const oldestMs = ordered.length ? ordered[0].capturedAtMs : Number.NaN;
  if (Number.isFinite(oldestMs) && params.targetMs - params.toleranceMs < oldestMs) {
    return { reason: 'HISTORY_WINDOW_EXHAUSTED' };
  }
  return { reason: params.missingReason };
}

export function buildOptionsReplayEvidence(params: {
  records: OpraUniverseSessionRecord[];
  request: OptionsReplayEvidenceRequest;
}): OptionsReplayEvidenceResult {
  const { request } = params;
  const records = Array.isArray(params.records) ? params.records : [];
  const maxCaptureDistanceMs = request.maxCaptureDistanceMs === undefined
    ? DEFAULT_OPTIONS_REPLAY_MAX_CAPTURE_DISTANCE_MS
    : request.maxCaptureDistanceMs;

  const base = {
    schemaVersion: OPTIONS_REPLAY_EVIDENCE_SCHEMA_VERSION,
    occSymbol: request.occSymbol,
    recordsScanned: records.length,
    maxCaptureDistanceMs,
    readOnly: true as const,
    executionEligible: false as const,
  };

  const entrySelection = selectPointInTimeQuote({
    records,
    occSymbol: request.occSymbol,
    targetMs: request.entryAtMs,
    toleranceMs: maxCaptureDistanceMs,
    missingReason: 'ENTRY_QUOTE_UNAVAILABLE',
  });
  if ('reason' in entrySelection) {
    return {
      ...base,
      status: 'INELIGIBLE',
      failureReason: entrySelection.reason,
      replay: null,
      entryEvidence: null,
      exitEvidence: null,
    };
  }

  const exitSelection = selectPointInTimeQuote({
    records,
    occSymbol: request.occSymbol,
    targetMs: request.exitAtMs,
    toleranceMs: maxCaptureDistanceMs,
    missingReason: 'EXIT_QUOTE_UNAVAILABLE',
  });
  if ('reason' in exitSelection) {
    return {
      ...base,
      status: 'INELIGIBLE',
      failureReason: exitSelection.reason,
      replay: null,
      entryEvidence: toEvidenceReference(entrySelection),
      exitEvidence: null,
    };
  }

  const replay = buildOptionsHistoricalReplay({
    occSymbol: request.occSymbol,
    entrySide: request.entrySide,
    entry: toReplayQuote(entrySelection),
    exit: toReplayQuote(exitSelection),
    policy: { contracts: request.contracts, ...(request.policy ?? {}) },
  });

  return {
    ...base,
    status: replay.status,
    failureReason: replay.status === 'INELIGIBLE' ? replay.ineligibilityReason : null,
    replay,
    entryEvidence: toEvidenceReference(entrySelection),
    exitEvidence: toEvidenceReference(exitSelection),
  };
}
