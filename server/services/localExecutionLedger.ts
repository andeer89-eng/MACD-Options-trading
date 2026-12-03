import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AccountRiskReservation,
  type ExecutionLedgerEvent,
  type ExecutionEventType,
  type TrackedExecutionOrder,
  type TradingControlState,
  type TradingControlUpdate,
  ExecutionLedgerConflictError,
  ExecutionLedgerUnavailableError,
  createExecutionLedger,
} from './executionLedger.ts';
import { canTransitionOrderIntent, type OrderIntentState } from './orderIntent.ts';
import { digestShadowInput } from './shadowInputManifest.ts';
import {
  applyTradingControlUpdate,
  createDefaultTradingControlState,
  normalizeTradingControlState,
} from './tradingControl.ts';

const GENESIS = '0'.repeat(64);
const MAX_SHADOW_REPLAY_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const SHADOW_REPLAY_CHUNK_BYTES = 128 * 1024;

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const obj = value as Record<string, unknown>;
  return '{' + Object.keys(obj).sort().filter(k => obj[k] !== undefined)
    .map(k => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
}

interface PersistedState {
  schemaVersion: 1;
  eventsByOrderKey: Record<string, ExecutionLedgerEvent[]>;
  orderIndexByKey: Record<string, TrackedExecutionOrder & { indexKey: string; backfilledAt?: string; backfillSource?: string }>;
  tradingControls: Record<string, TradingControlState>;
  botPortfolios: Record<string, {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    schemaVersion: 1;
    version: number;
    portfolio: Record<string, unknown> | null;
    updatedAt: string;
  }>;
  shadowRuns: Record<string, { record: Record<string, any>; chunks: Record<string, Record<string, any>> }>;
  accountRiskLeases: Record<string, Record<string, any>>;
  tradingCycleLeases: Record<string, Record<string, any>>;
  reconciliationLease: Record<string, any> | null;
  reconciliationRuns: Record<string, Record<string, any>>;
  integrityAudits: Record<string, Record<string, any>>;
  coverageAudits: Record<string, Record<string, any>>;
  operationalAlerts: Record<string, Record<string, any>>;
  optionLifecycleEvents: Record<string, Record<string, Record<string, any>>>;
  optionLifecycleSyncRuns: Record<string, Record<string, Record<string, any>>>;
}

function emptyState(): PersistedState {
  return {
    schemaVersion: 1,
    eventsByOrderKey: {},
    orderIndexByKey: {},
    tradingControls: {},
    botPortfolios: {},
    shadowRuns: {},
    accountRiskLeases: {},
    tradingCycleLeases: {},
    reconciliationLease: null,
    reconciliationRuns: {},
    integrityAudits: {},
    coverageAudits: {},
    operationalAlerts: {},
    optionLifecycleEvents: {},
    optionLifecycleSyncRuns: {},
  };
}

export interface LocalExecutionLedgerOptions {
  /** Path for durable JSON persistence; pass `null` to keep purely in-memory (tests). */
  persistencePath?: string | null;
  now?: () => number;
}

export function createLocalExecutionLedger(
  options: LocalExecutionLedgerOptions = {},
): ReturnType<typeof createExecutionLedger> {
  const now = options.now ?? Date.now;
  const resolvedPath = options.persistencePath === null
    ? null
    : path.resolve(options.persistencePath || path.join(process.cwd(), '.local-execution-ledger.json'));

  let state: PersistedState = emptyState();

  if (resolvedPath) {
    try {
      if (fs.existsSync(resolvedPath)) {
        const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8')) as Partial<PersistedState>;
        if (parsed && parsed.schemaVersion === 1) {
          state = { ...emptyState(), ...parsed };
        }
      }
    } catch {
      state = emptyState();
    }
  }

  function flush(): void {
    if (!resolvedPath) return;
    try {
      const dir = path.dirname(resolvedPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${resolvedPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(state), 'utf8');
      fs.renameSync(tmpPath, resolvedPath);
    } catch {
      // Non-fatal in ephemeral containers; state remains intact in memory.
    }
  }

  function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  async function append(
    input: Omit<ExecutionLedgerEvent, 'eventId' | 'sequence' | 'prevHash' | 'entryHash'>,
  ): Promise<ExecutionLedgerEvent> {
    if (!input.clientOrderId || input.clientOrderId.length > 128) throw new Error('Invalid client_order_id.');
    const orderKey = createHash('sha256').update(input.clientOrderId).digest('hex');
    const occurredAt = input.occurredAt || new Date(now()).toISOString();
    const eventId = createHash('sha256').update(canonical({
      eventType: input.eventType,
      clientOrderId: input.clientOrderId,
      brokerOrderId: input.brokerOrderId || null,
      payload: input.payload,
    })).digest('hex');

    const events = state.eventsByOrderKey[orderKey] || (state.eventsByOrderKey[orderKey] = []);
    const existing = events.find(e => e.eventId === eventId);
    if (existing) return clone(existing);

    const existingIndex = state.orderIndexByKey[orderKey];
    const nextIntentState = typeof input.payload.intentState === 'string' ? input.payload.intentState : '';
    const currentIntentState = String(existingIndex?.intentState || '');
    if (nextIntentState && !canTransitionOrderIntent(currentIntentState, nextIntentState)) {
      throw new ExecutionLedgerConflictError(`Invalid order intent transition ${currentIntentState || 'NONE'} -> ${nextIntentState}.`);
    }

    const last = events[events.length - 1];
    const sequence = (last?.sequence || 0) + 1;
    const prevHash = last?.entryHash || GENESIS;
    const base = { ...input, occurredAt, sequence, prevHash };
    const entryHash = createHash('sha256').update(canonical({ ...base, eventId })).digest('hex');
    const event: ExecutionLedgerEvent = { ...base, eventId, entryHash };
    events.push(event);

    state.orderIndexByKey[orderKey] = {
      indexKey: orderKey,
      clientOrderId: input.clientOrderId,
      brokerOrderId: input.brokerOrderId || existingIndex?.brokerOrderId || '',
      symbol: input.symbol,
      lastEventType: input.eventType,
      status: String(input.payload.status || existingIndex?.status || ''),
      intentState: (String(input.payload.intentState || existingIndex?.intentState || '') || undefined) as OrderIntentState | undefined,
      updatedAt: occurredAt,
    };

    flush();
    return clone(event);
  }

  async function readEvents(clientOrderId: string): Promise<ExecutionLedgerEvent[]> {
    if (!clientOrderId || clientOrderId.length > 128) throw new Error('Invalid client_order_id.');
    const orderKey = createHash('sha256').update(clientOrderId).digest('hex');
    const events = state.eventsByOrderKey[orderKey] || [];
    return clone(events).sort((a, b) => a.sequence - b.sequence);
  }

  function validateOwnerId(ownerId: string): string {
    const cleanOwner = String(ownerId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(cleanOwner)) throw new Error('Invalid Firebase owner UID.');
    return cleanOwner;
  }

  async function getTradingControl(ownerId: string): Promise<TradingControlState> {
    const cleanOwner = validateOwnerId(ownerId);
    const stored = state.tradingControls[cleanOwner];
    if (!stored) return createDefaultTradingControlState(cleanOwner, new Date(now()).toISOString());
    return normalizeTradingControlState(cleanOwner, stored as unknown as Record<string, unknown>, new Date(now()).toISOString());
  }

  async function setTradingControl(ownerId: string, update: TradingControlUpdate): Promise<TradingControlState> {
    const cleanOwner = validateOwnerId(ownerId);
    if (!Number.isInteger(update.expectedVersion) || update.expectedVersion < 0 ||
        typeof update.stockBotEnabled !== 'boolean' ||
        typeof update.optionBotEnabled !== 'boolean' ||
        typeof update.killSwitchEnabled !== 'boolean') {
      throw new Error('Invalid trading control update.');
    }
    const timestamp = new Date(now()).toISOString();
    const current = state.tradingControls[cleanOwner]
      ? normalizeTradingControlState(cleanOwner, state.tradingControls[cleanOwner] as unknown as Record<string, unknown>, timestamp)
      : createDefaultTradingControlState(cleanOwner, timestamp);
    if (current.version !== update.expectedVersion) throw new ExecutionLedgerConflictError();
    const next = applyTradingControlUpdate(current, update, timestamp);
    state.tradingControls[cleanOwner] = next;
    flush();
    return clone(next);
  }

  async function getBotPortfolioState(ownerId: string, botId: 'STOCK' | 'OPTION') {
    const cleanOwner = validateOwnerId(ownerId);
    const key = `${cleanOwner}_${botId}`;
    const stored = state.botPortfolios[key];
    if (!stored) {
      return { ownerId: cleanOwner, botId, schemaVersion: 1 as const, version: 0, portfolio: null, updatedAt: new Date(now()).toISOString() };
    }
    return clone(stored);
  }

  async function setBotPortfolioState(input: {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    expectedVersion: number;
    portfolio: Record<string, unknown>;
  }) {
    const cleanOwner = validateOwnerId(input.ownerId);
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0 ||
        !input.portfolio || typeof input.portfolio !== 'object' || Array.isArray(input.portfolio)) {
      throw new Error('Invalid bot portfolio update.');
    }
    const serialized = JSON.stringify(input.portfolio);
    if (Buffer.byteLength(serialized, 'utf8') > 512 * 1024) {
      throw new Error('Bot portfolio payload exceeds the 512 KiB safety limit.');
    }
    const portfolio = JSON.parse(serialized) as Record<string, unknown>;
    if ('isAutoPilotActive' in portfolio) portfolio.isAutoPilotActive = false;

    const key = `${cleanOwner}_${input.botId}`;
    const existing = state.botPortfolios[key];
    const currentVersion = existing ? existing.version : 0;
    if (currentVersion !== input.expectedVersion) {
      throw new ExecutionLedgerConflictError('Bot portfolio changed concurrently. Reload and retry.');
    }
    const next = {
      ownerId: cleanOwner,
      botId: input.botId,
      schemaVersion: 1 as const,
      version: currentVersion + 1,
      portfolio,
      updatedAt: new Date(now()).toISOString(),
    };
    state.botPortfolios[key] = next;
    flush();
    return clone(next);
  }

  function shadowKey(ownerId: string, botId: 'STOCK' | 'OPTION', runId: string): string {
    const cleanOwner = validateOwnerId(ownerId);
    return `${cleanOwner}_${botId}_${runId}`;
  }

  async function recordBotShadowRun(input: {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    runId: string;
    startedAt: string;
    completedAt: string;
    fencingToken: number;
    portfolioVersion: number;
    result: Record<string, unknown>;
    inputSnapshot?: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    validateOwnerId(input.ownerId);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(input.runId || '')) ||
        !Number.isInteger(input.fencingToken) || input.fencingToken < 1 ||
        !Number.isInteger(input.portfolioVersion) || input.portfolioVersion < 0 ||
        !Number.isFinite(Date.parse(input.startedAt)) || !Number.isFinite(Date.parse(input.completedAt)) ||
        !input.result || typeof input.result !== 'object' || Array.isArray(input.result)) {
      throw new Error('Invalid bot shadow run record.');
    }
    const serializedResult = JSON.stringify(input.result);
    if (Buffer.byteLength(serializedResult, 'utf8') > 512 * 1024) {
      throw new Error('Bot shadow result exceeds the 512 KiB journal safety limit.');
    }
    const result = JSON.parse(serializedResult) as Record<string, unknown>;
    let snapshotBytes: Buffer | null = null;
    let snapshotDigest: string | null = null;
    let snapshotChunkCount = 0;
    if (input.inputSnapshot !== undefined) {
      if (!input.inputSnapshot || typeof input.inputSnapshot !== 'object' || Array.isArray(input.inputSnapshot)) {
        throw new Error('Invalid bot shadow replay input snapshot.');
      }
      const normalizedSnapshot = JSON.parse(JSON.stringify(input.inputSnapshot)) as Record<string, unknown>;
      snapshotBytes = Buffer.from(canonical(normalizedSnapshot), 'utf8');
      if (snapshotBytes.byteLength > MAX_SHADOW_REPLAY_SNAPSHOT_BYTES) {
        throw new Error('Bot shadow replay input snapshot exceeds the 4 MiB safety limit.');
      }
      const manifest = result.inputManifest as Record<string, unknown> | undefined;
      if (input.inputSnapshot.schemaVersion !== 1 ||
          input.inputSnapshot.assetClass !== input.botId ||
          typeof input.inputSnapshot.strategyVersion !== 'string' ||
          !Number.isFinite(Date.parse(String(input.inputSnapshot.capturedAt || ''))) ||
          !['config', 'brokerSnapshot', 'marketData', 'marketHealth'].every((key) =>
            Object.prototype.hasOwnProperty.call(input.inputSnapshot, key)) ||
          !manifest ||
          manifest.schemaVersion !== 1 ||
          manifest.assetClass !== input.botId ||
          result.source !== input.inputSnapshot.strategyVersion ||
          manifest.strategyVersion !== input.inputSnapshot.strategyVersion ||
          manifest.configDigest !== digestShadowInput(input.inputSnapshot.config) ||
          manifest.brokerSnapshotDigest !== digestShadowInput(input.inputSnapshot.brokerSnapshot) ||
          manifest.marketDataDigest !== digestShadowInput(input.inputSnapshot.marketData) ||
          manifest.marketHealthDigest !== digestShadowInput(input.inputSnapshot.marketHealth)) {
        throw new Error('Bot shadow replay input snapshot does not match its input manifest.');
      }
      snapshotDigest = createHash('sha256').update(snapshotBytes).digest('hex');
      snapshotChunkCount = Math.ceil(snapshotBytes.byteLength / SHADOW_REPLAY_CHUNK_BYTES);
    }

    const key = shadowKey(input.ownerId, input.botId, input.runId);
    if (state.shadowRuns[key]) {
      throw new ExecutionLedgerConflictError('Shadow run ID or replay snapshot chunk already exists; refusing to overwrite the immutable journal.');
    }

    const replaySnapshot = snapshotBytes && snapshotDigest
      ? {
          schemaVersion: 1,
          encoding: 'base64-utf8-json',
          byteLength: snapshotBytes.byteLength,
          chunkCount: snapshotChunkCount,
          chunkBytes: SHADOW_REPLAY_CHUNK_BYTES,
          digest: snapshotDigest,
        }
      : null;

    const record = {
      schemaVersion: 1,
      runId: input.runId,
      ownerId: input.ownerId,
      botId: input.botId,
      source: typeof result.source === 'string' ? result.source : (input.botId === 'STOCK' ? 'SERVER_STOCK_SHADOW_V1' : 'SERVER_OPTION_SHADOW_V1'),
      cycleStatus: 'COMPLETED',
      resultStatus: String(result.status || 'UNKNOWN'),
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      fencingToken: input.fencingToken,
      portfolioVersion: input.portfolioVersion,
      inputDigest: typeof result.configDigest === 'string' ? result.configDigest : null,
      resultDigest: createHash('sha256').update(canonical(result)).digest('hex'),
      replaySnapshot,
      result,
    };
    const chunks: Record<string, Record<string, any>> = {};
    if (snapshotBytes && snapshotDigest) {
      for (let index = 0; index < snapshotChunkCount; index++) {
        const chunk = snapshotBytes.subarray(
          index * SHADOW_REPLAY_CHUNK_BYTES,
          Math.min(snapshotBytes.byteLength, (index + 1) * SHADOW_REPLAY_CHUNK_BYTES),
        );
        const chunkId = String(index).padStart(4, '0');
        chunks[chunkId] = {
          runId: input.runId,
          chunkIndex: index,
          chunkCount: snapshotChunkCount,
          snapshotDigest,
          payloadBase64: chunk.toString('base64'),
        };
      }
    }
    state.shadowRuns[key] = { record, chunks };
    flush();
    return clone(record);
  }

  async function getBotShadowReplayInputs(ownerId: string, botId: 'STOCK' | 'OPTION', runId: string) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(runId || ''))) throw new Error('Invalid shadow run ID.');
    const key = shadowKey(ownerId, botId, runId);
    const entry = state.shadowRuns[key];
    if (!entry) return null;
    const { record, chunks } = entry;
    if (record.botId !== botId || record.runId !== runId) return null;
    if (!record.result || typeof record.result !== 'object' ||
        createHash('sha256').update(canonical(record.result)).digest('hex') !== record.resultDigest) {
      throw new ExecutionLedgerUnavailableError('Shadow run result integrity verification failed.');
    }
    const metadata = record.replaySnapshot as Record<string, unknown> | null;
    if (!metadata || metadata.schemaVersion !== 1) return null;
    const chunkCount = Number(metadata.chunkCount);
    const byteLength = Number(metadata.byteLength);
    const chunkBytes = Number(metadata.chunkBytes);
    const expectedDigest = String(metadata.digest || '');
    const buffers: Buffer[] = [];
    for (let index = 0; index < chunkCount; index++) {
      const chunkId = String(index).padStart(4, '0');
      const chunk = chunks[chunkId];
      if (!chunk || typeof chunk.payloadBase64 !== 'string') {
        throw new ExecutionLedgerUnavailableError('Shadow replay snapshot is incomplete.');
      }
      buffers.push(Buffer.from(chunk.payloadBase64, 'base64'));
    }
    const snapshotBytes = Buffer.concat(buffers);
    if (snapshotBytes.byteLength !== byteLength ||
        chunkBytes !== SHADOW_REPLAY_CHUNK_BYTES ||
        createHash('sha256').update(snapshotBytes).digest('hex') !== expectedDigest) {
      throw new ExecutionLedgerUnavailableError('Shadow replay snapshot integrity verification failed.');
    }
    const inputSnapshot = JSON.parse(snapshotBytes.toString('utf8')) as Record<string, unknown>;
    return { record: clone(record), inputSnapshot };
  }

  async function listBotShadowRuns(ownerId: string, botId: 'STOCK' | 'OPTION', limit = 20): Promise<Record<string, unknown>[]> {
    const cleanOwner = validateOwnerId(ownerId);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    const prefix = `${cleanOwner}_${botId}_`;
    return Object.entries(state.shadowRuns)
      .filter(([key, val]) => key.startsWith(prefix) && val.record.botId === botId)
      .map(([, val]) => clone(val.record))
      .sort((a, b) => String(b.completedAt || '').localeCompare(String(a.completedAt || '')))
      .slice(0, safeLimit);
  }

  function normalizeAccountKey(accountId: string): string {
    const cleanAccountId = String(accountId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(cleanAccountId)) {
      throw new Error('Invalid Alpaca account ID for account-level risk lease.');
    }
    return createHash('sha256').update(cleanAccountId).digest('hex');
  }

  async function acquireAccountRiskLease(input: { accountId: string; clientOrderId: string; leaseMs: number }) {
    const clientOrderId = String(input.clientOrderId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(clientOrderId) ||
        !Number.isFinite(input.leaseMs) || input.leaseMs < 10_000 || input.leaseMs > 300_000) {
      throw new Error('Invalid account-level risk lease parameters.');
    }
    const accountKey = normalizeAccountKey(input.accountId);
    const current = state.accountRiskLeases[accountKey] || {};
    const nowMs = now();
    if (Number(current.expiresAt || 0) > nowMs) return null;
    const fencingToken = Math.max(0, Math.floor(Number(current.fencingToken) || 0)) + 1;
    const expiresAt = nowMs + input.leaseMs;
    state.accountRiskLeases[accountKey] = {
      ...current,
      accountKey,
      clientOrderId,
      fencingToken,
      acquiredAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt,
    };
    flush();
    return { accountId: input.accountId, clientOrderId, fencingToken, expiresAt };
  }

  async function isAccountRiskLeaseValid(input: { accountId: string; clientOrderId: string; fencingToken: number }): Promise<boolean> {
    if (!Number.isInteger(input.fencingToken) || input.fencingToken < 1) return false;
    const accountKey = normalizeAccountKey(input.accountId);
    const current = state.accountRiskLeases[accountKey];
    if (!current) return false;
    return current.accountKey === accountKey &&
      current.clientOrderId === String(input.clientOrderId || '').trim() &&
      Number(current.fencingToken) === input.fencingToken &&
      Number(current.expiresAt || 0) > now();
  }

  async function releaseAccountRiskLease(input: { accountId: string; clientOrderId: string; fencingToken: number }): Promise<boolean> {
    if (!Number.isInteger(input.fencingToken) || input.fencingToken < 1) return false;
    const accountKey = normalizeAccountKey(input.accountId);
    const current = state.accountRiskLeases[accountKey];
    if (!current ||
        current.accountKey !== accountKey ||
        current.clientOrderId !== String(input.clientOrderId || '').trim() ||
        Number(current.fencingToken) !== input.fencingToken) {
      return false;
    }
    const nowMs = now();
    state.accountRiskLeases[accountKey] = {
      ...current,
      expiresAt: 0,
      releasedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
    flush();
    return true;
  }

  async function reserveAccountRiskReservation(input: {
    accountId: string;
    clientOrderId: string;
    fencingToken: number;
    symbol: string;
    assetClass: 'us_equity' | 'us_option';
    side: 'buy' | 'sell';
    qty: number;
    exposureUsd: number;
    baselinePositionQty: number;
    source: string;
  }): Promise<boolean> {
    const clientOrderId = String(input.clientOrderId || '').trim();
    const symbol = String(input.symbol || '').trim().toUpperCase();
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(clientOrderId) ||
        (!/^[A-Z][A-Z0-9.\-]{0,20}$/.test(symbol) && !/^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol)) ||
        !Number.isInteger(input.fencingToken) || input.fencingToken < 1 ||
        !['buy', 'sell'].includes(input.side) ||
        !Number.isFinite(input.qty) || input.qty <= 0 ||
        !Number.isFinite(input.exposureUsd) || input.exposureUsd < 0 ||
        !Number.isFinite(input.baselinePositionQty)) {
      throw new Error('Invalid account risk reservation parameters.');
    }
    const accountKey = normalizeAccountKey(input.accountId);
    const current = state.accountRiskLeases[accountKey];
    if (!current ||
        current.accountKey !== accountKey ||
        current.clientOrderId !== clientOrderId ||
        Number(current.fencingToken) !== input.fencingToken ||
        Number(current.expiresAt || 0) <= now()) {
      return false;
    }
    const reservations = Array.isArray(current.reservations) ? (current.reservations as AccountRiskReservation[]) : [];
    const existing = reservations.find(item => item.clientOrderId === clientOrderId);
    if (existing) {
      const sameReservation = existing.symbol === symbol &&
        existing.side === input.side &&
        Number(existing.qty) === input.qty &&
        Number(existing.exposureUsd) === input.exposureUsd &&
        Number(existing.baselinePositionQty) === input.baselinePositionQty;
      if (!sameReservation) {
        throw new ExecutionLedgerConflictError('An order client ID is already bound to a different account risk reservation.');
      }
      return true;
    }
    if (reservations.length >= 250) {
      throw new ExecutionLedgerUnavailableError('Account risk reservation capacity is exhausted; manual cleanup is required.');
    }
    const nowIso = new Date(now()).toISOString();
    const reservation: AccountRiskReservation = {
      clientOrderId,
      symbol,
      assetClass: input.assetClass,
      side: input.side,
      qty: input.qty,
      exposureUsd: Number(input.exposureUsd.toFixed(2)),
      baselinePositionQty: Number(input.baselinePositionQty.toFixed(6)),
      source: input.source,
      status: 'RESERVED',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    state.accountRiskLeases[accountKey] = {
      ...current,
      reservations: [...reservations, reservation],
      updatedAt: nowIso,
    };
    flush();
    return true;
  }

  async function listAccountRiskReservations(accountId: string): Promise<AccountRiskReservation[]> {
    const accountKey = normalizeAccountKey(accountId);
    const current = state.accountRiskLeases[accountKey];
    if (!current || !Array.isArray(current.reservations)) return [];
    return clone(current.reservations) as AccountRiskReservation[];
  }

  async function setAccountRiskReservationStatus(input: {
    accountId: string;
    clientOrderId: string;
    fencingToken: number;
    status: 'SUBMITTED' | 'UNKNOWN';
    brokerOrderId?: string;
  }): Promise<boolean> {
    const clientOrderId = String(input.clientOrderId || '').trim();
    const accountKey = normalizeAccountKey(input.accountId);
    const current = state.accountRiskLeases[accountKey];
    if (!current ||
        current.accountKey !== accountKey ||
        current.clientOrderId !== clientOrderId ||
        Number(current.fencingToken) !== input.fencingToken ||
        Number(current.expiresAt || 0) <= now()) {
      return false;
    }
    const reservations = Array.isArray(current.reservations) ? (current.reservations as AccountRiskReservation[]) : [];
    const index = reservations.findIndex(item => item.clientOrderId === clientOrderId);
    if (index < 0) return false;
    const nowIso = new Date(now()).toISOString();
    const nextReservations = reservations.slice();
    nextReservations[index] = {
      ...nextReservations[index],
      status: input.status,
      ...(input.brokerOrderId ? { brokerOrderId: input.brokerOrderId } : {}),
      updatedAt: nowIso,
    };
    state.accountRiskLeases[accountKey] = { ...current, reservations: nextReservations, updatedAt: nowIso };
    flush();
    return true;
  }

  async function removeAccountRiskReservationUnderLease(input: {
    accountId: string;
    clientOrderId: string;
    fencingToken: number;
  }): Promise<boolean> {
    const clientOrderId = String(input.clientOrderId || '').trim();
    const accountKey = normalizeAccountKey(input.accountId);
    const current = state.accountRiskLeases[accountKey];
    if (!current ||
        current.accountKey !== accountKey ||
        current.clientOrderId !== clientOrderId ||
        Number(current.fencingToken) !== input.fencingToken ||
        Number(current.expiresAt || 0) <= now()) {
      return false;
    }
    const reservations = Array.isArray(current.reservations) ? (current.reservations as AccountRiskReservation[]) : [];
    const nextReservations = reservations.filter(item => item.clientOrderId !== clientOrderId);
    if (nextReservations.length === reservations.length) return true;
    state.accountRiskLeases[accountKey] = {
      ...current,
      reservations: nextReservations,
      updatedAt: new Date(now()).toISOString(),
    };
    flush();
    return true;
  }

  async function resolveAccountRiskReservation(input: { accountId: string; clientOrderId: string }): Promise<boolean> {
    const clientOrderId = String(input.clientOrderId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(clientOrderId)) return false;
    const accountKey = normalizeAccountKey(input.accountId);
    const current = state.accountRiskLeases[accountKey];
    if (!current) return false;
    if (Number(current.expiresAt || 0) > now()) return false;
    const reservations = Array.isArray(current.reservations) ? (current.reservations as AccountRiskReservation[]) : [];
    const nextReservations = reservations.filter(item => item.clientOrderId !== clientOrderId);
    if (nextReservations.length === reservations.length) return true;
    state.accountRiskLeases[accountKey] = {
      ...current,
      reservations: nextReservations,
      updatedAt: new Date(now()).toISOString(),
    };
    flush();
    return true;
  }

  async function acquireTradingCycleLease(input: {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    workerId: string;
    leaseMs: number;
  }) {
    const cleanOwner = validateOwnerId(input.ownerId);
    const workerId = String(input.workerId || '').trim();
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(workerId) ||
        !Number.isFinite(input.leaseMs) || input.leaseMs < 10_000 || input.leaseMs > 300_000) {
      throw new Error('Invalid trading cycle lease parameters.');
    }
    const key = `${cleanOwner}_${input.botId}`;
    const current = state.tradingCycleLeases[key];
    const nowMs = now();
    if (current && Number(current.expiresAt || 0) > nowMs) return null;
    const fencingToken = Math.max(0, Math.floor(Number(current?.fencingToken) || 0)) + 1;
    const expiresAt = nowMs + input.leaseMs;
    state.tradingCycleLeases[key] = {
      ownerId: cleanOwner,
      botId: input.botId,
      workerId,
      fencingToken,
      acquiredAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt,
    };
    flush();
    return { ownerId: cleanOwner, botId: input.botId, workerId, fencingToken, expiresAt };
  }

  async function renewTradingCycleLease(input: {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    workerId: string;
    fencingToken: number;
    leaseMs: number;
  }): Promise<boolean> {
    if (!Number.isInteger(input.fencingToken) || input.fencingToken < 1 ||
        !Number.isFinite(input.leaseMs) || input.leaseMs < 10_000 || input.leaseMs > 300_000) {
      throw new Error('Invalid trading cycle lease renewal parameters.');
    }
    const key = `${validateOwnerId(input.ownerId)}_${input.botId}`;
    const current = state.tradingCycleLeases[key];
    const nowMs = now();
    if (!current || current.ownerId !== input.ownerId || current.workerId !== input.workerId ||
        Number(current.fencingToken) !== input.fencingToken || Number(current.expiresAt || 0) <= nowMs) {
      return false;
    }
    current.expiresAt = nowMs + input.leaseMs;
    current.updatedAt = new Date(nowMs).toISOString();
    flush();
    return true;
  }

  async function isTradingCycleLeaseValid(input: {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    workerId: string;
    fencingToken: number;
  }): Promise<boolean> {
    if (!Number.isInteger(input.fencingToken) || input.fencingToken < 1) return false;
    const key = `${validateOwnerId(input.ownerId)}_${input.botId}`;
    const current = state.tradingCycleLeases[key];
    if (!current) return false;
    return current.ownerId === input.ownerId &&
      current.botId === input.botId &&
      current.workerId === input.workerId &&
      Number(current.fencingToken) === input.fencingToken &&
      Number(current.expiresAt || 0) > now();
  }

  async function releaseTradingCycleLease(input: {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    workerId: string;
    fencingToken: number;
  }): Promise<boolean> {
    if (!Number.isInteger(input.fencingToken) || input.fencingToken < 1) return false;
    const key = `${validateOwnerId(input.ownerId)}_${input.botId}`;
    const current = state.tradingCycleLeases[key];
    if (!current || current.ownerId !== input.ownerId || current.workerId !== input.workerId ||
        Number(current.fencingToken) !== input.fencingToken) {
      return false;
    }
    const nowMs = now();
    current.expiresAt = 0;
    current.releasedAt = new Date(nowMs).toISOString();
    current.updatedAt = new Date(nowMs).toISOString();
    flush();
    return true;
  }

  async function acquireReconciliationLease(ownerId: string, leaseMs: number): Promise<boolean> {
    if (!ownerId || !Number.isFinite(leaseMs) || leaseMs < 10_000) throw new Error('Invalid reconciliation lease parameters.');
    const current = state.reconciliationLease;
    const nowMs = now();
    if (current && Number(current.expiresAt || 0) > nowMs && current.ownerId !== ownerId) return false;
    state.reconciliationLease = { ownerId, expiresAt: nowMs + leaseMs, updatedAt: new Date(nowMs).toISOString() };
    flush();
    return true;
  }

  async function renewReconciliationLease(ownerId: string, leaseMs: number): Promise<boolean> {
    const current = state.reconciliationLease;
    const nowMs = now();
    if (!current || current.ownerId !== ownerId || Number(current.expiresAt || 0) <= nowMs) return false;
    current.expiresAt = nowMs + leaseMs;
    current.updatedAt = new Date(nowMs).toISOString();
    flush();
    return true;
  }

  async function releaseReconciliationLease(ownerId: string): Promise<void> {
    const current = state.reconciliationLease;
    if (!current || current.ownerId !== ownerId) return;
    state.reconciliationLease = { ownerId: '', expiresAt: 0, updatedAt: new Date(now()).toISOString() };
    flush();
  }

  async function recordReconciliationRun(run: {
    runId: string;
    startedAt: string;
    completedAt: string;
    status: 'completed' | 'partial' | 'failed' | 'skipped';
    scanned: number;
    reconciled: number;
    skippedTerminal: number;
    failed: number;
    errorCount: number;
    errors: Array<{ clientOrderId: string; error: string }>;
    runType?: string;
    summary?: Record<string, number>;
    rows?: Array<Record<string, string | number>>;
  }): Promise<void> {
    if (!run.runId || run.runId.length > 128) throw new Error('Invalid reconciliation run ID.');
    state.reconciliationRuns[run.runId] = clone(run);
    flush();
  }

  async function listReconciliationRuns(options: { limit?: number } = {}): Promise<Record<string, any>[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 50)));
    return Object.values(state.reconciliationRuns)
      .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
      .slice(0, limit)
      .map(item => clone(item));
  }

  async function upsertOperationalAlert(input: {
    alertId: string;
    type: string;
    severity: 'INFO' | 'WARNING' | 'CRITICAL';
    title: string;
    message: string;
    source: string;
    evidence?: Record<string, string | number | boolean | null>;
  }): Promise<void> {
    if (!input.alertId || input.alertId.length > 128) throw new Error('Invalid alert ID.');
    const current = state.operationalAlerts[input.alertId] || {};
    const nowIso = new Date(now()).toISOString();
    state.operationalAlerts[input.alertId] = {
      alertId: input.alertId,
      type: input.type,
      severity: input.severity,
      title: input.title,
      message: input.message,
      source: input.source,
      status: 'ACTIVE',
      firstSeenAt: current.firstSeenAt || nowIso,
      lastSeenAt: nowIso,
      occurrenceCount: (Number(current.occurrenceCount) || 0) + 1,
      evidence: input.evidence || {},
      createdAt: current.createdAt || nowIso,
      updatedAt: nowIso,
      resolvedAt: null,
    };
    flush();
  }

  async function resolveOperationalAlert(alertId: string, resolution: string): Promise<void> {
    const current = state.operationalAlerts[alertId];
    if (!current || current.status !== 'ACTIVE') return;
    const nowIso = new Date(now()).toISOString();
    state.operationalAlerts[alertId] = { ...current, status: 'RESOLVED', resolvedAt: nowIso, updatedAt: nowIso, resolution };
    flush();
  }

  async function listOperationalAlerts(options: { status?: string; limit?: number } = {}): Promise<Record<string, any>[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit || 100)));
    return Object.values(state.operationalAlerts)
      .filter(alert => !options.status || alert.status === options.status)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      .slice(0, limit)
      .map(item => clone(item));
  }

  async function backfillTrackedOrderIndex(options: { maxEvents?: number } = {}) {
    const maxEvents = Math.max(1, Math.min(1_000_000, options.maxEvents ?? 500_000));
    let scannedEvents = 0;
    let indexedOrders = 0;
    let alreadyIndexed = 0;
    let skippedInvalid = 0;
    for (const [orderKey, events] of Object.entries(state.eventsByOrderKey)) {
      for (const event of events) {
        scannedEvents++;
        if (scannedEvents > maxEvents) {
          throw new ExecutionLedgerUnavailableError('Historical index backfill exceeded its configured event safety limit.');
        }
        if (!event.clientOrderId || !event.symbol || !event.eventType) {
          skippedInvalid++;
          continue;
        }
      }
      if (state.orderIndexByKey[orderKey]) {
        alreadyIndexed++;
        continue;
      }
      const sorted = [...events].sort((a, b) => a.sequence - b.sequence);
      const last = sorted[sorted.length - 1];
      if (!last) continue;
      state.orderIndexByKey[orderKey] = {
        indexKey: orderKey,
        clientOrderId: last.clientOrderId,
        brokerOrderId: last.brokerOrderId || '',
        symbol: String(last.symbol).toUpperCase(),
        lastEventType: last.eventType as ExecutionEventType,
        status: String(last.payload?.status || ''),
        intentState: (String(last.payload?.intentState || '') || undefined) as OrderIntentState | undefined,
        updatedAt: last.occurredAt || new Date(now()).toISOString(),
        backfilledAt: new Date(now()).toISOString(),
        backfillSource: 'historical-ledger-events',
      };
      indexedOrders++;
    }
    flush();
    return { scannedEvents, indexedOrders, alreadyIndexed, skippedInvalid };
  }

  async function listTrackedOrdersPage(options: { limit?: number; pageToken?: string } = {}) {
    const limit = Math.max(1, Math.min(1000, Math.floor(options.limit || 500)));
    const all = Object.values(state.orderIndexByKey);
    const offset = options.pageToken ? Math.max(0, Number(options.pageToken) || 0) : 0;
    const orders = clone(all.slice(offset, offset + limit));
    const nextPageToken = offset + limit < all.length ? String(offset + limit) : '';
    return { orders, nextPageToken };
  }

  async function listTrackedOrders(): Promise<TrackedExecutionOrder[]> {
    return Object.values(state.orderIndexByKey)
      .filter(item => item.clientOrderId && item.symbol)
      .map(item => clone(item));
  }

  async function recordIntegrityAudit(report: Record<string, unknown>): Promise<void> {
    const auditId = String(report.auditId || '');
    if (!auditId || auditId.length > 128) throw new Error('Invalid integrity audit ID.');
    state.integrityAudits[auditId] = clone(report);
    flush();
  }

  async function listIntegrityAudits(options: { limit?: number } = {}): Promise<Record<string, any>[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 20)));
    return Object.values(state.integrityAudits)
      .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
      .slice(0, limit)
      .map(item => clone(item));
  }

  async function recordCoverageAudit(report: Record<string, unknown>): Promise<void> {
    const auditId = String(report.auditId || '');
    if (!auditId || auditId.length > 128) throw new Error('Invalid broker coverage audit ID.');
    state.coverageAudits[auditId] = clone(report);
    flush();
  }

  async function listCoverageAudits(options: { limit?: number } = {}): Promise<Record<string, any>[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 20)));
    return Object.values(state.coverageAudits)
      .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
      .slice(0, limit)
      .map(item => clone(item));
  }

  async function recordOptionLifecycleActivities(input: {
    ownerId: string;
    activities: Array<{
      id: string;
      activity_type: string;
      activity_sub_type?: string;
      date: string;
      symbol: string;
      qty: number;
      net_amount: number;
      price: number | null;
      status: string;
      description: string;
    }>;
    fetchedAt: string;
    historyComplete: boolean;
    historyError?: string;
  }): Promise<Record<string, unknown>> {
    const ownerId = String(input.ownerId || '');
    if (!ownerId || ownerId.length > 256) throw new Error('Invalid option lifecycle owner ID.');
    if (!Array.isArray(input.activities) || input.activities.length > 10_000) {
      throw new Error('Option lifecycle activity batch is invalid or exceeds 10,000 records.');
    }
    const fetchedAtMs = Date.parse(String(input.fetchedAt || ''));
    if (!Number.isFinite(fetchedAtMs) || typeof input.historyComplete !== 'boolean') {
      throw new Error('Option lifecycle sync requires a valid fetchedAt timestamp and completeness flag.');
    }
    const fetchedAt = new Date(fetchedAtMs).toISOString();
    const ownerBucket = state.optionLifecycleEvents[ownerId] || (state.optionLifecycleEvents[ownerId] = {});
    const syncBucket = state.optionLifecycleSyncRuns[ownerId] || (state.optionLifecycleSyncRuns[ownerId] = {});
    const allowedTypes = new Set(['OPASN', 'OPEXC', 'OPEXP', 'OPTRD', 'OPCA', 'OPCSH']);
    const normalized = new Map<string, Record<string, unknown>>();

    for (const raw of input.activities) {
      const activityId = String(raw?.id || '').trim();
      const activityType = String(raw?.activity_type || '').trim().toUpperCase();
      const date = String(raw?.date || '').trim();
      const symbol = String(raw?.symbol || '').trim().toUpperCase();
      const qty = Number(raw?.qty);
      const netAmount = Number(raw?.net_amount);
      const price = raw?.price === null || raw?.price === undefined ? null : Number(raw.price);
      const status = String(raw?.status || '').trim();
      const description = String(raw?.description || '').slice(0, 500);
      if (!activityId || activityId.length > 256 || !allowedTypes.has(activityType) ||
          !Number.isFinite(Date.parse(date)) || (!symbol && activityType !== 'OPCSH') || symbol.length > 32 ||
          !Number.isFinite(qty) || !Number.isFinite(netAmount) ||
          (price !== null && (!Number.isFinite(price) || price < 0)) ||
          !status || status.length > 64) {
        throw new Error('Broker returned a malformed option lifecycle activity; refusing to persist it.');
      }
      const activitySubType = String(raw?.activity_sub_type || '').trim().toUpperCase();
      const activityKey = [activityId, activityType, symbol].join('|');
      const payload = {
        schemaVersion: 2,
        activityKey,
        activityId,
        activityType,
        activitySubType,
        date,
        symbol,
        qty,
        netAmount,
        price,
        status,
        description,
        source: 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
      };
      const eventDigest = digestShadowInput(payload);
      const previous = normalized.get(activityKey);
      if (previous && previous.eventDigest !== eventDigest) {
        throw new ExecutionLedgerConflictError('Alpaca returned conflicting payloads for one option lifecycle activity key.');
      }
      if (!previous) normalized.set(activityKey, { ...payload, ownerId, eventDigest, firstObservedAt: fetchedAt });
    }

    let insertedCount = 0;
    let duplicateCount = 0;
    const eventDigests: string[] = [];
    for (const event of normalized.values()) {
      const docId = event.activityType === 'OPTRD' || event.activityType === 'OPCA'
        ? createHash('sha256').update(String(event.activityKey)).digest('hex')
        : createHash('sha256').update(String(event.activityId)).digest('hex');
      eventDigests.push(String(event.eventDigest));
      const existing = ownerBucket[docId];
      if (existing) {
        if (existing.eventDigest !== event.eventDigest) {
          throw new ExecutionLedgerConflictError('An immutable Alpaca option lifecycle activity changed after it was first recorded.');
        }
        duplicateCount++;
      } else {
        ownerBucket[docId] = clone(event);
        insertedCount++;
      }
    }
    eventDigests.sort();

    const syncId = createHash('sha256').update(canonical({
      ownerId,
      fetchedAt,
      historyComplete: input.historyComplete,
      historyError: input.historyError || null,
      receivedCount: input.activities.length,
      eventDigests,
    })).digest('hex');
    const syncPayload = {
      schemaVersion: 1,
      syncId,
      ownerId,
      source: 'ALPACA_PAPER_ACCOUNT_ACTIVITY',
      mode: 'PAPER',
      fetchedAt,
      historyComplete: input.historyComplete,
      historyError: String(input.historyError || '').slice(0, 500) || null,
      receivedCount: input.activities.length,
      uniqueEventCount: normalized.size,
      eventDigest: digestShadowInput(eventDigests),
    };
    const syncRecord = { ...syncPayload, syncDigest: digestShadowInput(syncPayload) };
    if (syncBucket[syncId] && syncBucket[syncId].syncDigest !== syncRecord.syncDigest) {
      throw new ExecutionLedgerConflictError('An immutable option lifecycle sync manifest changed after it was first recorded.');
    }
    syncBucket[syncId] = syncRecord;
    flush();

    return {
      syncId,
      fetchedAt,
      receivedCount: input.activities.length,
      uniqueEventCount: normalized.size,
      insertedCount,
      duplicateCount,
      historyComplete: input.historyComplete,
      historyError: String(input.historyError || '').slice(0, 500) || null,
      eventDigest: syncRecord.eventDigest,
    };
  }

  async function listOptionLifecycleActivities(
    ownerId: string,
    options: { limit?: number; pageToken?: string } = {},
  ) {
    if (!ownerId || ownerId.length > 256) throw new Error('Invalid option lifecycle owner ID.');
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit || 100)));
    const offset = options.pageToken ? Math.max(0, Number(options.pageToken) || 0) : 0;
    const all = Object.values(state.optionLifecycleEvents[ownerId] || {})
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const events = clone(all.slice(offset, offset + limit));
    const nextPageToken = offset + limit < all.length ? String(offset + limit) : null;
    return { events, nextPageToken };
  }

  async function listAllOptionLifecycleActivities(
    ownerId: string,
    options: { maxPages?: number; maxRecords?: number } = {},
  ) {
    const maxRecords = Math.max(1, Math.min(50_000, Math.floor(options.maxRecords || 50_000)));
    const all = Object.values(state.optionLifecycleEvents[ownerId] || {})
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const complete = all.length <= maxRecords;
    return { events: clone(all.slice(0, maxRecords)), complete, nextPageToken: null };
  }

  async function listOptionLifecycleSyncRuns(
    ownerId: string,
    options: { limit?: number; pageToken?: string } = {},
  ) {
    if (!ownerId || ownerId.length > 256) throw new Error('Invalid option lifecycle owner ID.');
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 20)));
    const offset = options.pageToken ? Math.max(0, Number(options.pageToken) || 0) : 0;
    const all = Object.values(state.optionLifecycleSyncRuns[ownerId] || {})
      .sort((a, b) => String(b.fetchedAt || '').localeCompare(String(a.fetchedAt || '')));
    const syncRuns = clone(all.slice(offset, offset + limit));
    const nextPageToken = offset + limit < all.length ? String(offset + limit) : null;
    return { syncRuns, nextPageToken };
  }

  return {
    recordOptionLifecycleActivities,
    listOptionLifecycleActivities,
    listAllOptionLifecycleActivities,
    listOptionLifecycleSyncRuns,
    append,
    readEvents,
    listTrackedOrders,
    listTrackedOrdersPage,
    recordIntegrityAudit,
    listIntegrityAudits,
    recordCoverageAudit,
    listCoverageAudits,
    backfillTrackedOrderIndex,
    getTradingControl,
    setTradingControl,
    getBotPortfolioState,
    setBotPortfolioState,
    recordBotShadowRun,
    listBotShadowRuns,
    getBotShadowReplayInputs,
    acquireAccountRiskLease,
    isAccountRiskLeaseValid,
    releaseAccountRiskLease,
    reserveAccountRiskReservation,
    listAccountRiskReservations,
    setAccountRiskReservationStatus,
    removeAccountRiskReservationUnderLease,
    resolveAccountRiskReservation,
    acquireTradingCycleLease,
    renewTradingCycleLease,
    isTradingCycleLeaseValid,
    releaseTradingCycleLease,
    acquireReconciliationLease,
    renewReconciliationLease,
    releaseReconciliationLease,
    recordReconciliationRun,
    listReconciliationRuns,
    upsertOperationalAlert,
    resolveOperationalAlert,
    listOperationalAlerts,
  };
}
