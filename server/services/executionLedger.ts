import { createHash, createSign } from 'node:crypto';
import { canTransitionOrderIntent, OrderIntentState } from './orderIntent.ts';
import { digestShadowInput } from './shadowInputManifest.ts';
import {
  createDefaultTradingControlState,
  normalizeTradingControlState,
  applyTradingControlUpdate,
  type PersistentTradingControlState,
  type PersistentTradingControlUpdate,
} from './tradingControl.ts';

export type ExecutionEventType =
  | 'ORDER_INTENT_CREATED'
  | 'ORDER_RISK_APPROVED'
  | 'ORDER_SUBMISSION_PENDING'
  | 'ORDER_SUBMISSION_UNKNOWN'
  | 'ORDER_SUBMITTED'
  | 'ORDER_REPLAYED'
  | 'ORDER_REJECTED'
  | 'ORDER_CANCELED'
  | 'FILL_RECORDED'
  | 'RECONCILIATION';

export interface ExecutionLedgerEvent {
  eventId: string;
  sequence: number;
  eventType: ExecutionEventType;
  clientOrderId: string;
  brokerOrderId?: string;
  symbol: string;
  occurredAt: string;
  payload: Record<string, string | number | boolean | null>;
  prevHash: string;
  entryHash: string;
}

export interface AccountRiskReservation {
  clientOrderId: string;
  symbol: string;
  assetClass: 'us_equity' | 'us_option';
  side: 'buy' | 'sell';
  qty: number;
  exposureUsd: number;
  baselinePositionQty: number;
  source: 'MANUAL' | 'STOCK_BOT' | 'OPTION_BOT' | string;
  status: 'RESERVED' | 'SUBMITTED' | 'UNKNOWN';
  brokerOrderId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TrackedExecutionOrder {
  clientOrderId: string;
  brokerOrderId?: string;
  symbol: string;
  lastEventType: ExecutionEventType;
  status?: string;
  intentState?: OrderIntentState;
  updatedAt: string;
}

export interface ExecutionLedgerOptions {
  projectId: string;
  databaseId?: string;
  serviceAccountJson: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class ExecutionLedgerUnavailableError extends Error {
  constructor(message = 'Persistent execution ledger is unavailable.') {
    super(message);
    this.name = 'ExecutionLedgerUnavailableError';
  }
}

export class ExecutionLedgerConflictError extends Error {
  constructor(message = 'Trading control state changed concurrently. Reload and retry.') {
    super(message);
    this.name = 'ExecutionLedgerConflictError';
  }
}

export type TradingControlState = PersistentTradingControlState;
export type TradingControlUpdate = PersistentTradingControlUpdate;

const GENESIS = '0'.repeat(64);
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const obj = value as Record<string, unknown>;
  return '{' + Object.keys(obj).sort().filter(k => obj[k] !== undefined)
    .map(k => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
}

export function verifyExecutionLedgerChain(events: ExecutionLedgerEvent[]): { valid: boolean; length: number; headHash: string; brokenAtSequence: number | null } {
  let previous = GENESIS;
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    const { entryHash, ...base } = event;
    const expected = createHash('sha256').update(canonical(base)).digest('hex');
    if (event.sequence !== index + 1 || event.prevHash !== previous || entryHash !== expected) {
      return { valid: false, length: events.length, headHash: events[events.length - 1]?.entryHash || GENESIS, brokenAtSequence: event.sequence };
    }
    previous = entryHash;
  }
  return { valid: true, length: events.length, headHash: previous, brokenAtSequence: null };
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function encodeFirestore(value: unknown): Record<string, unknown> {
  if (value === null) return { nullValue: null };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value)
    ? { integerValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeFirestore) } };
  if (typeof value === 'object') {
    return { mapValue: { fields: Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, encodeFirestore(v)])) } };
  }
  return { nullValue: null };
}

function decodeFirestore(value: any): any {
  if (!value || typeof value !== 'object') return null;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('nullValue' in value) return null;
  if ('mapValue' in value) return Object.fromEntries(Object.entries(value.mapValue.fields || {}).map(([k, v]) => [k, decodeFirestore(v)]));
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decodeFirestore);
  return null;
}

function fields(data: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, encodeFirestore(value)]));
}

function fromDocument(document: any): Record<string, any> {
  return Object.fromEntries(Object.entries(document?.fields || {}).map(([key, value]) => [key, decodeFirestore(value)]));
}

export function createExecutionLedger(options: ExecutionLedgerOptions) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  let accessToken = '';
  let tokenExpiresAt = 0;
  let serviceAccount: { client_email: string; private_key: string; token_uri?: string };

  try {
    serviceAccount = JSON.parse(options.serviceAccountJson);
    if (!serviceAccount.client_email || !serviceAccount.private_key) throw new Error('Missing service account fields');
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must contain a valid service-account JSON document.');
  }

  const databaseId = (options.databaseId || '').trim() || '(default)';
  const databaseRoot = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(options.projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;

  async function getAccessToken(): Promise<string> {
    if (accessToken && now() < tokenExpiresAt - 60_000) return accessToken;
    const issued = Math.floor(now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = base64url(JSON.stringify({
      iss: serviceAccount.client_email, scope: SCOPE,
      aud: serviceAccount.token_uri || TOKEN_URI,
      iat: issued, exp: issued + 3600,
    }));
    const unsigned = header + '.' + claim;
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const assertion = unsigned + '.' + signer.sign(serviceAccount.private_key, 'base64url');
    let response: Response;
    try {
      response = await fetchImpl(serviceAccount.token_uri || TOKEN_URI, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      throw new ExecutionLedgerUnavailableError('Google OAuth token endpoint is unreachable.');
    }
    if (!response.ok) throw new ExecutionLedgerUnavailableError(`Google OAuth returned HTTP ${response.status}.`);
    const token = await response.json() as { access_token?: string; expires_in?: number };
    if (!token.access_token) throw new ExecutionLedgerUnavailableError('Google OAuth did not return an access token.');
    accessToken = token.access_token;
    tokenExpiresAt = now() + Math.max(60, token.expires_in || 3600) * 1000;
    return accessToken;
  }

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await getAccessToken();
    let response: Response;
    try {
      response = await fetchImpl(databaseRoot + path, {
        ...init,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
        signal: init.signal || AbortSignal.timeout(8000),
      });
    } catch {
      throw new ExecutionLedgerUnavailableError('Firestore request failed.');
    }
    if (!response.ok && response.status !== 400 && response.status !== 404 && response.status !== 409 && response.status !== 412) {
      throw new ExecutionLedgerUnavailableError(`Firestore returned HTTP ${response.status}.`);
    }
    return response;
  }

  async function append(input: Omit<ExecutionLedgerEvent, 'eventId' | 'sequence' | 'prevHash' | 'entryHash'>): Promise<ExecutionLedgerEvent> {
    if (!input.clientOrderId || input.clientOrderId.length > 128) throw new Error('Invalid client_order_id.');
    const orderKey = createHash('sha256').update(input.clientOrderId).digest('hex');
    const basePath = `alpacaExecutionLedger/${orderKey}`;
    const headPath = basePath + '/metadata/head';
    const eventPath = basePath + '/events';
    const indexPath = `alpacaExecutionOrderIndex/${orderKey}`;
    const occurredAt = input.occurredAt || new Date(now()).toISOString();
    const eventId = createHash('sha256').update(canonical({
      eventType: input.eventType, clientOrderId: input.clientOrderId,
      brokerOrderId: input.brokerOrderId || null, payload: input.payload,
    })).digest('hex');
    const existingResponse = await request('/' + eventPath + '/' + eventId);
    if (existingResponse.ok) return fromDocument(await existingResponse.json()) as ExecutionLedgerEvent;

    for (let attempt = 0; attempt < 5; attempt++) {
      const headResponse = await request('/' + headPath);
      const headDoc = headResponse.ok ? await headResponse.json() as any : null;
      const head = fromDocument(headDoc);
      const indexResponse = await request('/' + indexPath);
      const indexDoc = indexResponse.ok ? await indexResponse.json() as any : null;
      const indexFields = fromDocument(indexDoc);
      const nextIntentState = typeof input.payload.intentState === 'string'
        ? input.payload.intentState
        : '';
      const currentIntentState = String(indexFields.intentState || '');
      if (nextIntentState && !canTransitionOrderIntent(currentIntentState, nextIntentState)) {
        throw new ExecutionLedgerConflictError(`Invalid order intent transition ${currentIntentState || 'NONE'} -> ${nextIntentState}.`);
      }
      const sequence = (Number(head.sequence) || 0) + 1;
      const prevHash = typeof head.entryHash === 'string' ? head.entryHash : GENESIS;
      const base = { ...input, occurredAt, sequence, prevHash };
      const entryHash = createHash('sha256').update(canonical({ ...base, eventId })).digest('hex');
      const event: ExecutionLedgerEvent = { ...base, eventId, entryHash };

      const writes: any[] = [{
        update: {
          name: `${databaseRoot}/${eventPath}/${eventId}`,
          fields: fields(event as unknown as Record<string, unknown>),
        },
        currentDocument: { exists: false },
      }, {
        update: {
          name: `${databaseRoot}/${headPath}`,
          fields: fields({ sequence, entryHash, updatedAt: occurredAt }),
        },
        currentDocument: headDoc?.updateTime ? { updateTime: headDoc.updateTime } : { exists: false },
      }, {
        update: {
          name: `${databaseRoot}/${indexPath}`,
          fields: fields({
            clientOrderId: input.clientOrderId,
            brokerOrderId: input.brokerOrderId || String(fromDocument(indexDoc).brokerOrderId || ''),
            symbol: input.symbol,
            lastEventType: input.eventType,
            status: String(input.payload.status || indexFields.status || ''),
            intentState: String(input.payload.intentState || indexFields.intentState || ''),
            updatedAt: occurredAt,
          }),
        },
        currentDocument: indexDoc?.updateTime ? { updateTime: indexDoc.updateTime } : { exists: false },
      }];
      const commit = await request(':commit', { method: 'POST', body: JSON.stringify({ writes }) });
      if (commit.ok) return event;
      const commitError = commit.status === 400 ? await commit.clone().json().catch(() => null) as any : null;
      const isConflict = commit.status === 409 || commit.status === 412 || commitError?.error?.status === 'FAILED_PRECONDITION' || commitError?.error?.status === 'ALREADY_EXISTS';
      if (isConflict) {
        const existing = await request('/' + eventPath + '/' + eventId);
        if (existing.ok) return fromDocument(await existing.json()) as ExecutionLedgerEvent;
      }
      if (!isConflict) {
        throw new ExecutionLedgerUnavailableError('Firestore ledger commit failed.');
      }
    }
    throw new ExecutionLedgerUnavailableError('Execution ledger contention exceeded retry limit.');
  }

  async function readEvents(clientOrderId: string): Promise<ExecutionLedgerEvent[]> {
    if (!clientOrderId || clientOrderId.length > 128) throw new Error('Invalid client_order_id.');
    const orderKey = createHash('sha256').update(clientOrderId).digest('hex');
    const collectionPath = `/alpacaExecutionLedger/${orderKey}/events`;
    const events: ExecutionLedgerEvent[] = [];
    const seenTokens = new Set<string>();
    let pageToken = '';

    // Firestore caps a page at 1,000 documents. Continue until the server
    // explicitly reports there are no more pages; never verify a truncated chain.
    for (let page = 0; page < 10_000; page++) {
      const query = new URLSearchParams({ pageSize: '1000', orderBy: 'sequence' });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await request(`${collectionPath}?${query.toString()}`);
      if (response.status === 404 && page === 0) return [];
      if (!response.ok) {
        throw new ExecutionLedgerUnavailableError('Firestore ledger history could not be read.');
      }
      const body = await response.json() as { documents?: any[]; nextPageToken?: string };
      events.push(...(body.documents || []).map(doc => fromDocument(doc) as ExecutionLedgerEvent));
      const next = body.nextPageToken || '';
      if (!next) return events.sort((a, b) => a.sequence - b.sequence);
      if (seenTokens.has(next)) {
        throw new ExecutionLedgerUnavailableError('Firestore returned a repeated ledger page token.');
      }
      seenTokens.add(next);
      pageToken = next;
    }
    throw new ExecutionLedgerUnavailableError('Execution ledger history exceeded the safe pagination limit.');
  }

  function tradingControlDocumentPath(ownerId: string): string {
    const cleanOwner = String(ownerId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(cleanOwner)) throw new Error('Invalid Firebase owner UID.');
    const ownerKey = createHash('sha256').update(cleanOwner).digest('hex');
    return `/alpacaExecutionControl/tradingControl_${ownerKey}`;
  }

  function defaultTradingControl(ownerId: string): TradingControlState {
    return createDefaultTradingControlState(ownerId, new Date(now()).toISOString());
  }

  async function getTradingControl(ownerId: string): Promise<TradingControlState> {
    const path = tradingControlDocumentPath(ownerId);
    const response = await request(path);
    if (response.status === 404) return defaultTradingControl(ownerId);
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Trading control state could not be read.');
    const document = await response.json() as any;
    const stored = fromDocument(document);
    return normalizeTradingControlState(ownerId, stored, new Date(now()).toISOString());
  }

  async function setTradingControl(ownerId: string, update: TradingControlUpdate): Promise<TradingControlState> {
    if (!Number.isInteger(update.expectedVersion) || update.expectedVersion < 0 ||
        typeof update.stockBotEnabled !== 'boolean' ||
        typeof update.optionBotEnabled !== 'boolean' ||
        typeof update.killSwitchEnabled !== 'boolean') {
      throw new Error('Invalid trading control update.');
    }
    const path = tradingControlDocumentPath(ownerId);
    const response = await request(path);
    const document = response.ok ? await response.json() as any : null;
    if (!response.ok && response.status !== 404) {
      throw new ExecutionLedgerUnavailableError('Trading control state could not be loaded for update.');
    }
    const current = document ? fromDocument(document) : defaultTradingControl(ownerId);
    const currentVersion = Math.max(0, Math.floor(Number(current.version) || 0));
    if (currentVersion !== update.expectedVersion) throw new ExecutionLedgerConflictError();

    const timestamp = new Date(now()).toISOString();
    const currentState = normalizeTradingControlState(ownerId, current as Record<string, unknown>, timestamp);
    const next: TradingControlState = applyTradingControlUpdate(currentState, update, timestamp);
    const commit = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: { name: databaseRoot + path, fields: fields(next as unknown as Record<string, unknown>) },
        currentDocument: document?.updateTime ? { updateTime: document.updateTime } : { exists: false },
      }] }),
    });
    const commitError = commit.status === 400
      ? await commit.clone().json().catch(() => null) as any
      : null;
    const isConflict = commit.status === 409 || commit.status === 412 ||
      commitError?.error?.status === 'FAILED_PRECONDITION' ||
      commitError?.error?.status === 'ALREADY_EXISTS';
    if (isConflict) throw new ExecutionLedgerConflictError();
    if (!commit.ok) throw new ExecutionLedgerUnavailableError('Trading control state could not be persisted.');
    return next;
  }

  async function botPortfolioDocumentPath(ownerId: string, botId: 'STOCK' | 'OPTION'): Promise<string> {
    const cleanOwner = String(ownerId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(cleanOwner)) throw new Error('Invalid Firebase owner UID.');
    const ownerKey = createHash('sha256').update(cleanOwner).digest('hex');
    return `/alpacaExecutionPortfolios/portfolio_${ownerKey}_${botId}`;
  }

  async function getBotPortfolioState(ownerId: string, botId: 'STOCK' | 'OPTION'): Promise<{
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    schemaVersion: 1;
    version: number;
    portfolio: Record<string, unknown> | null;
    updatedAt: string;
  }> {
    const path = await botPortfolioDocumentPath(ownerId, botId);
    const response = await request(path);
    if (response.status === 404) {
      return { ownerId, botId, schemaVersion: 1, version: 0, portfolio: null, updatedAt: new Date(now()).toISOString() };
    }
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Bot portfolio state could not be read.');
    const stored = fromDocument(await response.json());
    return {
      ownerId,
      botId,
      schemaVersion: 1,
      version: Math.max(0, Math.floor(Number(stored.version) || 0)),
      portfolio: stored.portfolio && typeof stored.portfolio === 'object' && !Array.isArray(stored.portfolio)
        ? stored.portfolio as Record<string, unknown>
        : null,
      updatedAt: String(stored.updatedAt || new Date(now()).toISOString()),
    };
  }

  async function setBotPortfolioState(input: {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    expectedVersion: number;
    portfolio: Record<string, unknown>;
  }): Promise<{
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    schemaVersion: 1;
    version: number;
    portfolio: Record<string, unknown>;
    updatedAt: string;
  }> {
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0 ||
        !input.portfolio || typeof input.portfolio !== 'object' || Array.isArray(input.portfolio)) {
      throw new Error('Invalid bot portfolio update.');
    }
    const serialized = JSON.stringify(input.portfolio);
    if (Buffer.byteLength(serialized, 'utf8') > 512 * 1024) {
      throw new Error('Bot portfolio payload exceeds the 512 KiB safety limit.');
    }
    const portfolio = JSON.parse(serialized) as Record<string, unknown>;
    // Portfolio preferences are never an authorization source for autonomous execution.
    if ('isAutoPilotActive' in portfolio) portfolio.isAutoPilotActive = false;
    const path = await botPortfolioDocumentPath(input.ownerId, input.botId);
    const response = await request(path);
    const doc = response.ok ? await response.json() as any : null;
    if (!doc && response.status !== 404) {
      throw new ExecutionLedgerUnavailableError('Bot portfolio state could not be checked before update.');
    }
    const current = fromDocument(doc);
    const currentVersion = Math.max(0, Math.floor(Number(current.version) || 0));
    if (currentVersion !== input.expectedVersion) {
      throw new ExecutionLedgerConflictError('Bot portfolio changed concurrently. Reload and retry.');
    }
    const updatedAt = new Date(now()).toISOString();
    const next = {
      ownerId: input.ownerId,
      botId: input.botId,
      schemaVersion: 1 as const,
      version: currentVersion + 1,
      portfolio,
      updatedAt,
    };
    const commit = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: { name: databaseRoot + path, fields: fields(next) },
        currentDocument: doc?.updateTime ? { updateTime: doc.updateTime } : { exists: false },
      }] }),
    });
    if (!commit.ok) {
      const errorBody = commit.status === 400 ? await commit.clone().json().catch(() => null) as any : null;
      if (commit.status === 409 || commit.status === 412 ||
          errorBody?.error?.status === 'FAILED_PRECONDITION' || errorBody?.error?.status === 'ALREADY_EXISTS') {
        throw new ExecutionLedgerConflictError('Bot portfolio changed concurrently. Reload and retry.');
      }
      throw new ExecutionLedgerUnavailableError('Bot portfolio state could not be persisted.');
    }
    return next;
  }

  function botShadowRunsCollectionPath(ownerId: string, botId: 'STOCK' | 'OPTION'): string {
    const cleanOwner = String(ownerId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(cleanOwner)) throw new Error('Invalid Firebase owner UID.');
    const ownerKey = createHash('sha256').update(cleanOwner).digest('hex');
    return `/alpacaExecutionShadowRuns_${ownerKey}_${botId}`;
  }

  const MAX_SHADOW_REPLAY_SNAPSHOT_BYTES = 4 * 1024 * 1024;
  const SHADOW_REPLAY_CHUNK_BYTES = 128 * 1024;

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
      try {
        const normalizedSnapshot = JSON.parse(JSON.stringify(input.inputSnapshot)) as Record<string, unknown>;
        const canonicalSnapshot = canonical(normalizedSnapshot);
        snapshotBytes = Buffer.from(canonicalSnapshot, 'utf8');
      } catch {
        throw new Error('Bot shadow replay input snapshot is not valid JSON data.');
      }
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

    const collection = botShadowRunsCollectionPath(input.ownerId, input.botId);
    const runId = input.runId;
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
      runId,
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
    const writes: any[] = [{
      update: { name: databaseRoot + collection + '/' + encodeURIComponent(runId), fields: fields(record) },
      currentDocument: { exists: false },
    }];
    if (snapshotBytes && snapshotDigest) {
      for (let index = 0; index < snapshotChunkCount; index++) {
        const chunk = snapshotBytes.subarray(
          index * SHADOW_REPLAY_CHUNK_BYTES,
          Math.min(snapshotBytes.byteLength, (index + 1) * SHADOW_REPLAY_CHUNK_BYTES),
        );
        const chunkId = String(index).padStart(4, '0');
        writes.push({
          update: {
            name: databaseRoot + collection + '/' + encodeURIComponent(runId) + '/inputSnapshots/' + chunkId,
            fields: fields({
              runId,
              chunkIndex: index,
              chunkCount: snapshotChunkCount,
              snapshotDigest,
              payloadBase64: chunk.toString('base64'),
            }),
          },
          currentDocument: { exists: false },
        });
      }
    }
    const response = await request(':commit', { method: 'POST', body: JSON.stringify({ writes }) });
    if (response.status === 400 || response.status === 409 || response.status === 412) {
      throw new ExecutionLedgerConflictError('Shadow run ID or replay snapshot chunk already exists; refusing to overwrite the immutable journal.');
    }
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Bot shadow run could not be journaled.');
    return record;
  }

  async function getBotShadowReplayInputs(ownerId: string, botId: 'STOCK' | 'OPTION', runId: string): Promise<{
    record: Record<string, unknown>;
    inputSnapshot: Record<string, unknown>;
  } | null> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(runId || ''))) throw new Error('Invalid shadow run ID.');
    const collection = botShadowRunsCollectionPath(ownerId, botId);
    const runPath = collection + '/' + encodeURIComponent(runId);
    const runResponse = await request(runPath);
    if (runResponse.status === 404) return null;
    if (!runResponse.ok) throw new ExecutionLedgerUnavailableError('Shadow run could not be read.');
    const record = fromDocument(await runResponse.json());
    if (record.botId !== botId || record.runId !== runId) return null;
    if (!record.result || typeof record.result !== 'object' ||
        createHash('sha256').update(canonical(record.result)).digest('hex') !== record.resultDigest) {
      throw new ExecutionLedgerUnavailableError('Shadow run result integrity verification failed.');
    }
    const metadata = record.replaySnapshot as Record<string, unknown> | null;
    if (!metadata || metadata.schemaVersion !== 1) return null;
    if (metadata.encoding !== 'base64-utf8-json') {
      throw new ExecutionLedgerUnavailableError('Shadow replay snapshot encoding is unsupported.');
    }
    const chunkCount = Number(metadata.chunkCount);
    const byteLength = Number(metadata.byteLength);
    const chunkBytes = Number(metadata.chunkBytes);
    const expectedDigest = String(metadata.digest || '');
    if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > 32 ||
        !Number.isInteger(byteLength) || byteLength < 1 || byteLength > MAX_SHADOW_REPLAY_SNAPSHOT_BYTES ||
        chunkBytes !== SHADOW_REPLAY_CHUNK_BYTES || chunkCount !== Math.ceil(byteLength / chunkBytes) ||
        !/^[a-f0-9]{64}$/.test(expectedDigest)) {
      throw new ExecutionLedgerUnavailableError('Shadow replay snapshot metadata is invalid.');
    }
    const chunks: Buffer[] = [];
    for (let index = 0; index < chunkCount; index++) {
      const chunkId = String(index).padStart(4, '0');
      const response = await request(runPath + '/inputSnapshots/' + chunkId);
      if (!response.ok) throw new ExecutionLedgerUnavailableError('Shadow replay snapshot is incomplete.');
      const chunk = fromDocument(await response.json());
      if (chunk.runId !== runId || Number(chunk.chunkIndex) !== index ||
          Number(chunk.chunkCount) !== chunkCount || chunk.snapshotDigest !== expectedDigest ||
          typeof chunk.payloadBase64 !== 'string') {
        throw new ExecutionLedgerUnavailableError('Shadow replay snapshot chunk metadata is inconsistent.');
      }
      const decoded = Buffer.from(chunk.payloadBase64, 'base64');
      const expectedChunkBytes = Math.min(SHADOW_REPLAY_CHUNK_BYTES, byteLength - index * SHADOW_REPLAY_CHUNK_BYTES);
      if (decoded.byteLength !== expectedChunkBytes) {
        throw new ExecutionLedgerUnavailableError('Shadow replay snapshot chunk has an invalid byte length.');
      }
      chunks.push(decoded);
    }
    const snapshotBytes = Buffer.concat(chunks);
    if (snapshotBytes.byteLength !== byteLength ||
        createHash('sha256').update(snapshotBytes).digest('hex') !== expectedDigest) {
      throw new ExecutionLedgerUnavailableError('Shadow replay snapshot integrity verification failed.');
    }
    let inputSnapshot: Record<string, unknown>;
    try {
      inputSnapshot = JSON.parse(snapshotBytes.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new ExecutionLedgerUnavailableError('Shadow replay snapshot is not valid JSON.');
    }
    const manifest = record.result?.inputManifest as Record<string, unknown> | undefined;
    if (!manifest || inputSnapshot.schemaVersion !== 1 || inputSnapshot.assetClass !== botId ||
        !Number.isFinite(Date.parse(String(inputSnapshot.capturedAt || ''))) ||
        record.source !== inputSnapshot.strategyVersion ||
        record.result?.source !== inputSnapshot.strategyVersion ||
        inputSnapshot.strategyVersion !== manifest.strategyVersion ||
        manifest.configDigest !== digestShadowInput(inputSnapshot.config) ||
        manifest.brokerSnapshotDigest !== digestShadowInput(inputSnapshot.brokerSnapshot) ||
        manifest.marketDataDigest !== digestShadowInput(inputSnapshot.marketData) ||
        manifest.marketHealthDigest !== digestShadowInput(inputSnapshot.marketHealth)) {
      throw new ExecutionLedgerUnavailableError('Shadow replay snapshot does not match its signed input manifest.');
    }
    return { record, inputSnapshot };
  }

  async function listBotShadowRuns(ownerId: string, botId: 'STOCK' | 'OPTION', limit = 20): Promise<Record<string, unknown>[]> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    const collection = botShadowRunsCollectionPath(ownerId, botId);
    const query = new URLSearchParams({ pageSize: String(safeLimit), orderBy: 'completedAt desc' });
    const response = await request(collection + '?' + query.toString());
    if (response.status === 404) return [];
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Bot shadow run history could not be listed.');
    const body = await response.json() as { documents?: any[] };
    return (body.documents || []).map(document => fromDocument(document))
      .filter(record => record.botId === botId && typeof record.runId === 'string');
  }

  function accountRiskLeasePath(accountId: string): string {
    const cleanAccountId = String(accountId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(cleanAccountId)) {
      throw new Error('Invalid Alpaca account ID for account-level risk lease.');
    }
    const accountKey = createHash('sha256').update(cleanAccountId).digest('hex');
    return `/alpacaExecutionControl/accountRisk_${accountKey}`;
  }

  async function acquireAccountRiskLease(input: {
    accountId: string;
    clientOrderId: string;
    leaseMs: number;
  }): Promise<{ accountId: string; clientOrderId: string; fencingToken: number; expiresAt: number } | null> {
    const clientOrderId = String(input.clientOrderId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(clientOrderId) ||
        !Number.isFinite(input.leaseMs) || input.leaseMs < 10_000 || input.leaseMs > 300_000) {
      throw new Error('Invalid account-level risk lease parameters.');
    }
    const path = accountRiskLeasePath(input.accountId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await request(path);
      const doc = response.ok ? await response.json() as any : null;
      if (!doc && response.status !== 404) {
        throw new ExecutionLedgerUnavailableError('Account-level risk lease could not be read.');
      }
      const current = fromDocument(doc);
      const nowMs = now();
      if (doc && Number(current.expiresAt || 0) > nowMs) return null;
      const fencingToken = Math.max(0, Math.floor(Number(current.fencingToken) || 0)) + 1;
      const expiresAt = nowMs + input.leaseMs;
      const commit = await request(':commit', {
        method: 'POST',
        body: JSON.stringify({ writes: [{
          update: {
            name: databaseRoot + path,
            fields: fields({
              // Acquiring the short-lived lock must never overwrite durable
              // reservations left by earlier broker submissions.
              ...current,
              accountKey: createHash('sha256').update(String(input.accountId).trim()).digest('hex'),
              clientOrderId,
              fencingToken,
              acquiredAt: new Date(nowMs).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
              expiresAt,
            }),
          },
          currentDocument: doc?.updateTime ? { updateTime: doc.updateTime } : { exists: false },
        }] }),
      });
      if (commit.ok) return { accountId: input.accountId, clientOrderId, fencingToken, expiresAt };
      const errorBody = commit.status === 400
        ? await commit.clone().json().catch(() => null) as any
        : null;
      const isConflict = commit.status === 409 || commit.status === 412 ||
        errorBody?.error?.status === 'FAILED_PRECONDITION' ||
        errorBody?.error?.status === 'ALREADY_EXISTS';
      if (!isConflict) {
        throw new ExecutionLedgerUnavailableError('Account-level risk lease could not be acquired.');
      }
    }
    return null;
  }

  async function isAccountRiskLeaseValid(input: {
    accountId: string;
    clientOrderId: string;
    fencingToken: number;
  }): Promise<boolean> {
    if (!Number.isInteger(input.fencingToken) || input.fencingToken < 1) return false;
    const clientOrderId = String(input.clientOrderId || '').trim();
    const accountKey = createHash('sha256').update(String(input.accountId || '').trim()).digest('hex');
    const path = accountRiskLeasePath(input.accountId);
    const response = await request(path);
    if (response.status === 404) return false;
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Account-level risk lease could not be verified.');
    const current = fromDocument(await response.json());
    return current.accountKey === accountKey &&
      current.clientOrderId === clientOrderId &&
      Number(current.fencingToken) === input.fencingToken &&
      Number(current.expiresAt || 0) > now();
  }

  async function releaseAccountRiskLease(input: {
    accountId: string;
    clientOrderId: string;
    fencingToken: number;
  }): Promise<boolean> {
    if (!Number.isInteger(input.fencingToken) || input.fencingToken < 1) return false;
    const clientOrderId = String(input.clientOrderId || '').trim();
    const accountKey = createHash('sha256').update(String(input.accountId || '').trim()).digest('hex');
    const path = accountRiskLeasePath(input.accountId);
    const response = await request(path);
    if (!response.ok) return false;
    const doc = await response.json() as any;
    const current = fromDocument(doc);
    if (current.accountKey !== accountKey ||
        current.clientOrderId !== clientOrderId ||
        Number(current.fencingToken) !== input.fencingToken) return false;
    const nowMs = now();
    const commit = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: {
          name: databaseRoot + path,
          fields: fields({
            ...current,
            expiresAt: 0,
            releasedAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString(),
          }),
        },
        currentDocument: { updateTime: doc.updateTime },
      }] }),
    });
    return commit.ok;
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
    source: 'MANUAL' | 'STOCK_BOT' | 'OPTION_BOT' | string;
  }): Promise<boolean> {
    const clientOrderId = String(input.clientOrderId || '').trim();
    const symbol = String(input.symbol || '').trim().toUpperCase();
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(clientOrderId) ||
        !/^[A-Z][A-Z0-9.\-]{0,20}$/.test(symbol) && !/^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol) ||
        !Number.isInteger(input.fencingToken) || input.fencingToken < 1 ||
        !['buy', 'sell'].includes(input.side) ||
        !Number.isFinite(input.qty) || input.qty <= 0 ||
        !Number.isFinite(input.exposureUsd) || input.exposureUsd < 0 ||
        !Number.isFinite(input.baselinePositionQty)) {
      throw new Error('Invalid account risk reservation parameters.');
    }
    const accountKey = createHash('sha256').update(String(input.accountId || '').trim()).digest('hex');
    const path = accountRiskLeasePath(input.accountId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await request(path);
      if (!response.ok) throw new ExecutionLedgerUnavailableError('Account risk reservation lease could not be read.');
      const doc = await response.json() as any;
      const current = fromDocument(doc);
      if (current.accountKey !== accountKey ||
          current.clientOrderId !== clientOrderId ||
          Number(current.fencingToken) !== input.fencingToken ||
          Number(current.expiresAt || 0) <= now()) {
        return false;
      }
      const reservations = Array.isArray(current.reservations) ? current.reservations as AccountRiskReservation[] : [];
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
      const nowMs = now();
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
        createdAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      };
      const commit = await request(':commit', {
        method: 'POST',
        body: JSON.stringify({ writes: [{
          update: {
            name: databaseRoot + path,
            fields: fields({
              ...current,
              reservations: [...reservations, reservation],
              updatedAt: new Date(nowMs).toISOString(),
            }),
          },
          currentDocument: { updateTime: doc.updateTime },
        }] }),
      });
      if (commit.ok) return true;
      const errorBody = commit.status === 400
        ? await commit.clone().json().catch(() => null) as any
        : null;
      const isConflict = commit.status === 409 || commit.status === 412 ||
        errorBody?.error?.status === 'FAILED_PRECONDITION';
      if (!isConflict) throw new ExecutionLedgerUnavailableError('Account risk reservation could not be persisted.');
    }
    return false;
  }

  async function listAccountRiskReservations(accountId: string): Promise<AccountRiskReservation[]> {
    const path = accountRiskLeasePath(accountId);
    const response = await request(path);
    if (response.status === 404) return [];
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Account risk reservations could not be read.');
    const current = fromDocument(await response.json());
    const reservations = Array.isArray(current.reservations) ? current.reservations : [];
    return reservations.filter((item: any) =>
      item && typeof item.clientOrderId === 'string' &&
      typeof item.symbol === 'string' && Number.isFinite(Number(item.exposureUsd))
    ) as AccountRiskReservation[];
  }

  async function setAccountRiskReservationStatus(input: {
    accountId: string;
    clientOrderId: string;
    fencingToken: number;
    status: 'SUBMITTED' | 'UNKNOWN';
    brokerOrderId?: string;
  }): Promise<boolean> {
    const clientOrderId = String(input.clientOrderId || '').trim();
    const accountKey = createHash('sha256').update(String(input.accountId || '').trim()).digest('hex');
    const path = accountRiskLeasePath(input.accountId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await request(path);
      if (!response.ok) return false;
      const doc = await response.json() as any;
      const current = fromDocument(doc);
      if (current.accountKey !== accountKey ||
          current.clientOrderId !== clientOrderId ||
          Number(current.fencingToken) !== input.fencingToken ||
          Number(current.expiresAt || 0) <= now()) return false;
      const reservations = Array.isArray(current.reservations) ? current.reservations as AccountRiskReservation[] : [];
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
      const commit = await request(':commit', {
        method: 'POST',
        body: JSON.stringify({ writes: [{
          update: {
            name: databaseRoot + path,
            fields: fields({ ...current, reservations: nextReservations, updatedAt: nowIso }),
          },
          currentDocument: { updateTime: doc.updateTime },
        }] }),
      });
      if (commit.ok) return true;
      const errorBody = commit.status === 400
        ? await commit.clone().json().catch(() => null) as any
        : null;
      if (!(commit.status === 409 || commit.status === 412 || errorBody?.error?.status === 'FAILED_PRECONDITION')) {
        throw new ExecutionLedgerUnavailableError('Account risk reservation status could not be persisted.');
      }
    }
    return false;
  }

  async function removeAccountRiskReservationUnderLease(input: {
    accountId: string;
    clientOrderId: string;
    fencingToken: number;
  }): Promise<boolean> {
    const clientOrderId = String(input.clientOrderId || '').trim();
    const accountKey = createHash('sha256').update(String(input.accountId || '').trim()).digest('hex');
    const path = accountRiskLeasePath(input.accountId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await request(path);
      if (!response.ok) return false;
      const doc = await response.json() as any;
      const current = fromDocument(doc);
      if (current.accountKey !== accountKey ||
          current.clientOrderId !== clientOrderId ||
          Number(current.fencingToken) !== input.fencingToken ||
          Number(current.expiresAt || 0) <= now()) return false;
      const reservations = Array.isArray(current.reservations) ? current.reservations as AccountRiskReservation[] : [];
      const nextReservations = reservations.filter(item => item.clientOrderId !== clientOrderId);
      if (nextReservations.length === reservations.length) return true;
      const nowIso = new Date(now()).toISOString();
      const commit = await request(':commit', {
        method: 'POST',
        body: JSON.stringify({ writes: [{
          update: {
            name: databaseRoot + path,
            fields: fields({ ...current, reservations: nextReservations, updatedAt: nowIso }),
          },
          currentDocument: { updateTime: doc.updateTime },
        }] }),
      });
      if (commit.ok) return true;
      const errorBody = commit.status === 400
        ? await commit.clone().json().catch(() => null) as any
        : null;
      if (!(commit.status === 409 || commit.status === 412 || errorBody?.error?.status === 'FAILED_PRECONDITION')) {
        throw new ExecutionLedgerUnavailableError('Account risk reservation could not be removed.');
      }
    }
    return false;
  }

  async function resolveAccountRiskReservation(input: {
    accountId: string;
    clientOrderId: string;
  }): Promise<boolean> {
    const clientOrderId = String(input.clientOrderId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(clientOrderId)) return false;
    const path = accountRiskLeasePath(input.accountId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await request(path);
      if (response.status === 404) return false;
      if (!response.ok) throw new ExecutionLedgerUnavailableError('Account risk reservation could not be resolved.');
      const doc = await response.json() as any;
      const current = fromDocument(doc);
      // A submitter currently owns the account lock. Let its serialized risk
      // evaluation finish before changing the reservation set.
      if (Number(current.expiresAt || 0) > now()) return false;
      const reservations = Array.isArray(current.reservations) ? current.reservations as AccountRiskReservation[] : [];
      const nextReservations = reservations.filter(item => item.clientOrderId !== clientOrderId);
      if (nextReservations.length === reservations.length) return true;
      const nowIso = new Date(now()).toISOString();
      const commit = await request(':commit', {
        method: 'POST',
        body: JSON.stringify({ writes: [{
          update: {
            name: databaseRoot + path,
            fields: fields({ ...current, reservations: nextReservations, updatedAt: nowIso }),
          },
          currentDocument: { updateTime: doc.updateTime },
        }] }),
      });
      if (commit.ok) return true;
      const errorBody = commit.status === 400
        ? await commit.clone().json().catch(() => null) as any
        : null;
      if (!(commit.status === 409 || commit.status === 412 || errorBody?.error?.status === 'FAILED_PRECONDITION')) {
        throw new ExecutionLedgerUnavailableError('Account risk reservation could not be resolved.');
      }
    }
    return false;
  }

  async function tradingCycleLeasePath(ownerId: string, botId: 'STOCK' | 'OPTION'): Promise<string> {
    const cleanOwner = String(ownerId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(cleanOwner)) throw new Error('Invalid Firebase owner UID.');
    const ownerKey = createHash('sha256').update(cleanOwner).digest('hex');
    return `/alpacaExecutionControl/tradingCycle_${ownerKey}_${botId}`;
  }

  async function acquireTradingCycleLease(input: {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    workerId: string;
    leaseMs: number;
  }): Promise<{ ownerId: string; botId: 'STOCK' | 'OPTION'; workerId: string; fencingToken: number; expiresAt: number } | null> {
    const workerId = String(input.workerId || '').trim();
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(workerId) ||
        !Number.isFinite(input.leaseMs) || input.leaseMs < 10_000 || input.leaseMs > 300_000) {
      throw new Error('Invalid trading cycle lease parameters.');
    }
    const path = await tradingCycleLeasePath(input.ownerId, input.botId);
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await request(path);
      const doc = response.ok ? await response.json() as any : null;
      if (!doc && response.status !== 404) {
        throw new ExecutionLedgerUnavailableError('Trading cycle lease could not be read.');
      }
      const current = fromDocument(doc);
      const nowMs = now();
      if (doc && Number(current.expiresAt || 0) > nowMs) return null;
      const fencingToken = Math.max(0, Math.floor(Number(current.fencingToken) || 0)) + 1;
      const expiresAt = nowMs + input.leaseMs;
      const commit = await request(':commit', {
        method: 'POST',
        body: JSON.stringify({ writes: [{
          update: {
            name: databaseRoot + path,
            fields: fields({
              ownerId: input.ownerId,
              botId: input.botId,
              workerId,
              fencingToken,
              acquiredAt: new Date(nowMs).toISOString(),
              updatedAt: new Date(nowMs).toISOString(),
              expiresAt,
            }),
          },
          currentDocument: doc?.updateTime ? { updateTime: doc.updateTime } : { exists: false },
        }] }),
      });
      if (commit.ok) return { ownerId: input.ownerId, botId: input.botId, workerId, fencingToken, expiresAt };
      if (commit.status !== 400 && commit.status !== 409 && commit.status !== 412) {
        throw new ExecutionLedgerUnavailableError('Trading cycle lease could not be acquired.');
      }
    }
    return null;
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
    const path = await tradingCycleLeasePath(input.ownerId, input.botId);
    const response = await request(path);
    if (!response.ok) return false;
    const doc = await response.json() as any;
    const current = fromDocument(doc);
    const nowMs = now();
    if (current.ownerId !== input.ownerId || current.workerId !== input.workerId ||
        Number(current.fencingToken) !== input.fencingToken || Number(current.expiresAt || 0) <= nowMs) return false;
    const commit = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: {
          name: databaseRoot + path,
          fields: fields({ ...current, expiresAt: nowMs + input.leaseMs, updatedAt: new Date(nowMs).toISOString() }),
        },
        currentDocument: { updateTime: doc.updateTime },
      }] }),
    });
    return commit.ok;
  }

  async function isTradingCycleLeaseValid(input: {
    ownerId: string;
    botId: 'STOCK' | 'OPTION';
    workerId: string;
    fencingToken: number;
  }): Promise<boolean> {
    if (!Number.isInteger(input.fencingToken) || input.fencingToken < 1) return false;
    const path = await tradingCycleLeasePath(input.ownerId, input.botId);
    const response = await request(path);
    if (response.status === 404) return false;
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Trading cycle lease could not be verified.');
    const current = fromDocument(await response.json());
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
    const path = await tradingCycleLeasePath(input.ownerId, input.botId);
    const response = await request(path);
    if (!response.ok) return false;
    const doc = await response.json() as any;
    const current = fromDocument(doc);
    if (current.ownerId !== input.ownerId || current.workerId !== input.workerId ||
        Number(current.fencingToken) !== input.fencingToken) return false;
    const nowMs = now();
    const commit = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: {
          name: databaseRoot + path,
          fields: fields({ ...current, expiresAt: 0, releasedAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString() }),
        },
        currentDocument: { updateTime: doc.updateTime },
      }] }),
    });
    return commit.ok;
  }

  async function acquireReconciliationLease(ownerId: string, leaseMs: number): Promise<boolean> {
    if (!ownerId || !Number.isFinite(leaseMs) || leaseMs < 10_000) throw new Error('Invalid reconciliation lease parameters.');
    const path = '/alpacaExecutionControl/reconciliationLease';
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await request(path);
      const doc = response.ok ? await response.json() as any : null;
      const current = fromDocument(doc);
      const nowMs = now();
      if (doc && Number(current.expiresAt || 0) > nowMs && current.ownerId !== ownerId) return false;
      const expiresAt = nowMs + leaseMs;
      const commit = await request(':commit', {
        method: 'POST',
        body: JSON.stringify({ writes: [{
          update: {
            name: databaseRoot + path,
            fields: fields({ ownerId, expiresAt, updatedAt: new Date(nowMs).toISOString() }),
          },
          currentDocument: doc?.updateTime ? { updateTime: doc.updateTime } : { exists: false },
        }] }),
      });
      if (commit.ok) return true;
      if (commit.status !== 400 && commit.status !== 409 && commit.status !== 412) {
        throw new ExecutionLedgerUnavailableError('Reconciliation lease could not be acquired.');
      }
    }
    return false;
  }

  async function renewReconciliationLease(ownerId: string, leaseMs: number): Promise<boolean> {
    const path = '/alpacaExecutionControl/reconciliationLease';
    const response = await request(path);
    if (!response.ok) return false;
    const doc = await response.json() as any;
    const current = fromDocument(doc);
    if (current.ownerId !== ownerId || Number(current.expiresAt || 0) <= now()) return false;
    const nowMs = now();
    const commit = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: {
          name: databaseRoot + path,
          fields: fields({ ownerId, expiresAt: nowMs + leaseMs, updatedAt: new Date(nowMs).toISOString() }),
        },
        currentDocument: { updateTime: doc.updateTime },
      }] }),
    });
    return commit.ok;
  }

  async function releaseReconciliationLease(ownerId: string): Promise<void> {
    const path = '/alpacaExecutionControl/reconciliationLease';
    const response = await request(path);
    if (!response.ok) return;
    const doc = await response.json() as any;
    const current = fromDocument(doc);
    if (current.ownerId !== ownerId) return;
    const nowMs = now();
    await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: {
          name: databaseRoot + path,
          fields: fields({ ownerId: '', expiresAt: 0, updatedAt: new Date(nowMs).toISOString() }),
        },
        currentDocument: { updateTime: doc.updateTime },
      }] }),
    });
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
    const path = '/alpacaExecutionRuns/' + encodeURIComponent(run.runId);
    const response = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: { name: databaseRoot + path, fields: fields(run as unknown as Record<string, unknown>) },
        currentDocument: { exists: false },
      }] }),
    });
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Reconciliation run audit record could not be persisted.');
  }

  async function listReconciliationRuns(options: { limit?: number } = {}): Promise<Record<string, any>[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 50)));
    const runs: Record<string, any>[] = [];
    const seenTokens = new Set<string>();
    let pageToken = '';
    for (let page = 0; page < 100; page++) {
      const query = new URLSearchParams({ pageSize: String(Math.min(100, limit - runs.length)), orderBy: 'startedAt desc' });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await request('/alpacaExecutionRuns?' + query.toString());
      if (response.status === 404 && page === 0) return [];
      if (!response.ok) throw new ExecutionLedgerUnavailableError('Reconciliation run history could not be listed.');
      const body = await response.json() as { documents?: any[]; nextPageToken?: string };
      runs.push(...(body.documents || []).map(doc => fromDocument(doc)));
      if (runs.length >= limit) return runs.slice(0, limit);
      const next = body.nextPageToken || '';
      if (!next) return runs;
      if (seenTokens.has(next)) throw new ExecutionLedgerUnavailableError('Firestore returned a repeated reconciliation-run page token.');
      seenTokens.add(next);
      pageToken = next;
    }
    throw new ExecutionLedgerUnavailableError('Reconciliation run history exceeded the safe pagination limit.');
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
    const path = '/alpacaExecutionAlerts/' + encodeURIComponent(input.alertId);
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await request(path);
      const doc = response.ok ? await response.json() as any : null;
      const current = fromDocument(doc);
      const nowIso = new Date(now()).toISOString();
      const data = {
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
      const commit = await request(':commit', {
        method: 'POST',
        body: JSON.stringify({ writes: [{
          update: { name: databaseRoot + path, fields: fields(data) },
          currentDocument: doc?.updateTime ? { updateTime: doc.updateTime } : { exists: false },
        }] }),
      });
      if (commit.ok) return;
      if (commit.status !== 400 && commit.status !== 409 && commit.status !== 412) {
        throw new ExecutionLedgerUnavailableError('Operational alert could not be persisted.');
      }
    }
    throw new ExecutionLedgerUnavailableError('Operational alert update contention exceeded retry limit.');
  }

  async function resolveOperationalAlert(alertId: string, resolution: string): Promise<void> {
    const path = '/alpacaExecutionAlerts/' + encodeURIComponent(alertId);
    const response = await request(path);
    if (!response.ok) return;
    const doc = await response.json() as any;
    const current = fromDocument(doc);
    if (current.status !== 'ACTIVE') return;
    const nowIso = new Date(now()).toISOString();
    const data = { ...current, status: 'RESOLVED', resolvedAt: nowIso, updatedAt: nowIso, resolution };
    const commit = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: { name: databaseRoot + path, fields: fields(data) },
        currentDocument: { updateTime: doc.updateTime },
      }] }),
    });
    if (!commit.ok && commit.status !== 400 && commit.status !== 409 && commit.status !== 412) {
      throw new ExecutionLedgerUnavailableError('Operational alert resolution could not be persisted.');
    }
  }

  async function listOperationalAlerts(options: { status?: string; limit?: number } = {}): Promise<Record<string, any>[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit || 100)));
    const query = new URLSearchParams({ pageSize: String(limit), orderBy: 'updatedAt desc' });
    const response = await request('/alpacaExecutionAlerts?' + query.toString());
    if (response.status === 404) return [];
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Operational alerts could not be listed.');
    const body = await response.json() as { documents?: any[] };
    return (body.documents || []).map(doc => fromDocument(doc))
      .filter(alert => !options.status || alert.status === options.status);
  }

  async function backfillTrackedOrderIndex(options: { maxEvents?: number } = {}): Promise<{
    scannedEvents: number;
    indexedOrders: number;
    alreadyIndexed: number;
    skippedInvalid: number;
  }> {
    const maxEvents = Math.max(1, Math.min(1_000_000, options.maxEvents ?? 500_000));
    const orders = new Map<string, {
      clientOrderId: string;
      brokerOrderId: string;
      symbol: string;
      lastEventType: ExecutionEventType;
      updatedAt: string;
      latestSequence: number;
      status?: string;
      statusSequence: number;
      intentState?: OrderIntentState;
      intentStateSequence: number;
    }>();
    const seenCursors = new Set<string>();
    let cursorName = '';
    let scannedEvents = 0;
    let skippedInvalid = 0;

    for (let page = 0; page < 10_000; page++) {
      const structuredQuery = {
        from: [{ collectionId: 'events', allDescendants: true }],
        orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
        limit: 1000,
        ...(cursorName ? { startAt: { values: [{ referenceValue: cursorName }], before: false } } : {}),
      };
      const response = await request(':runQuery', {
        method: 'POST',
        body: JSON.stringify({ structuredQuery }),
      });
      if (!response.ok) throw new ExecutionLedgerUnavailableError('Historical execution events could not be enumerated for index backfill.');
      const rows = await response.json() as Array<{ document?: any }>;
      const documents = rows.map(row => row.document).filter(Boolean);
      if (!documents.length) break;

      for (const document of documents) {
        scannedEvents++;
        if (scannedEvents > maxEvents) {
          throw new ExecutionLedgerUnavailableError('Historical index backfill exceeded its configured event safety limit.');
        }
        const name = String(document.name || '');
        const match = name.match(/\/alpacaExecutionLedger\/([a-f0-9]{64})\/events\/[^/]+$/);
        const event = fromDocument(document);
        const clientOrderId = String(event.clientOrderId || '');
        if (!match || !clientOrderId || createHash('sha256').update(clientOrderId).digest('hex') !== match[1]) {
          skippedInvalid++;
          continue;
        }
        const sequence = Number(event.sequence);
        if (!Number.isSafeInteger(sequence) || sequence < 1 || !event.symbol || !event.eventType) {
          skippedInvalid++;
          continue;
        }
        const current = orders.get(match[1]);
        const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
        const occurredAt = String(event.occurredAt || '');
        if (!current || sequence > current.latestSequence) {
          orders.set(match[1], {
            clientOrderId,
            brokerOrderId: String(event.brokerOrderId || current?.brokerOrderId || ''),
            symbol: String(event.symbol).toUpperCase(),
            lastEventType: event.eventType as ExecutionEventType,
            updatedAt: occurredAt,
            latestSequence: sequence,
            status: current?.status,
            statusSequence: current?.statusSequence || 0,
            intentState: current?.intentState,
            intentStateSequence: current?.intentStateSequence || 0,
          });
        }
        const aggregate = orders.get(match[1])!;
        if (payload.status !== undefined && sequence >= aggregate.statusSequence) {
          aggregate.status = String(payload.status);
          aggregate.statusSequence = sequence;
        }
        if (payload.intentState !== undefined && sequence >= aggregate.intentStateSequence) {
          aggregate.intentState = String(payload.intentState) as OrderIntentState;
          aggregate.intentStateSequence = sequence;
        }
      }

      const lastName = String(documents[documents.length - 1]?.name || '');
      if (!lastName || seenCursors.has(lastName)) {
        throw new ExecutionLedgerUnavailableError('Historical index backfill encountered a repeated or invalid Firestore cursor.');
      }
      seenCursors.add(lastName);
      cursorName = lastName;
      if (documents.length < 1000) break;
      if (page === 9_999) throw new ExecutionLedgerUnavailableError('Historical index backfill exceeded the safe pagination limit.');
    }

    let indexedOrders = 0;
    let alreadyIndexed = 0;
    for (const [orderKey, order] of orders) {
      const indexPath = '/alpacaExecutionOrderIndex/' + orderKey;
      const existing = await request(indexPath);
      if (existing.ok) {
        alreadyIndexed++;
        continue;
      }
      if (existing.status !== 404) throw new ExecutionLedgerUnavailableError('Existing order index could not be checked during backfill.');
      const nowMs = now();
      const commit = await request(':commit', {
        method: 'POST',
        body: JSON.stringify({ writes: [{
          update: {
            name: databaseRoot + indexPath,
            fields: fields({
              clientOrderId: order.clientOrderId,
              brokerOrderId: order.brokerOrderId,
              symbol: order.symbol,
              lastEventType: order.lastEventType,
              status: order.status || '',
              intentState: order.intentState || '',
              updatedAt: order.updatedAt || new Date(nowMs).toISOString(),
              backfilledAt: new Date(nowMs).toISOString(),
              backfillSource: 'historical-ledger-events',
            }),
          },
          currentDocument: { exists: false },
        }] }),
      });
      if (commit.ok) indexedOrders++;
      else {
        const errorBody = commit.status === 400 ? await commit.json().catch(() => null) as any : null;
        const conflict = commit.status === 409 || commit.status === 412 ||
          errorBody?.error?.status === 'ALREADY_EXISTS' || errorBody?.error?.status === 'FAILED_PRECONDITION';
        if (conflict) alreadyIndexed++;
        else throw new ExecutionLedgerUnavailableError('Historical order index backfill commit failed.');
      }
    }
    return { scannedEvents, indexedOrders, alreadyIndexed, skippedInvalid };
  }

  async function listTrackedOrdersPage(options: { limit?: number; pageToken?: string } = {}): Promise<{ orders: Array<TrackedExecutionOrder & { indexKey: string }>; nextPageToken: string }> {
    const limit = Math.max(1, Math.min(1000, Math.floor(options.limit || 500)));
    const query = new URLSearchParams({ pageSize: String(limit) });
    if (options.pageToken) query.set('pageToken', options.pageToken);
    const response = await request('/alpacaExecutionOrderIndex?' + query.toString());
    if (response.status === 404) return { orders: [], nextPageToken: '' };
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Tracked execution order index page could not be read.');
    const body = await response.json() as { documents?: any[]; nextPageToken?: string };
    const orders = (body.documents || []).map(doc => ({
      ...fromDocument(doc),
      indexKey: String(doc.name || '').split('/').pop() || '',
    })) as Array<TrackedExecutionOrder & { indexKey: string }>;
    return { orders, nextPageToken: body.nextPageToken || '' };
  }

  async function recordIntegrityAudit(report: Record<string, unknown>): Promise<void> {
    const auditId = String(report.auditId || '');
    if (!auditId || auditId.length > 128) throw new Error('Invalid integrity audit ID.');
    const path = '/alpacaExecutionIntegrityAudits/' + encodeURIComponent(auditId);
    const response = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: { name: databaseRoot + path, fields: fields(report) },
        currentDocument: { exists: false },
      }] }),
    });
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Integrity audit report could not be persisted.');
  }

  async function recordCoverageAudit(report: Record<string, unknown>): Promise<void> {
    const auditId = String(report.auditId || '');
    if (!auditId || auditId.length > 128) throw new Error('Invalid broker coverage audit ID.');
    const path = '/alpacaExecutionCoverageAudits/' + encodeURIComponent(auditId);
    const response = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({ writes: [{
        update: { name: databaseRoot + path, fields: fields(report) },
        currentDocument: { exists: false },
      }] }),
    });
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Broker coverage audit report could not be persisted.');
  }

  async function listCoverageAudits(options: { limit?: number } = {}): Promise<Record<string, any>[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 20)));
    const query = new URLSearchParams({ pageSize: String(limit), orderBy: 'startedAt desc' });
    const response = await request('/alpacaExecutionCoverageAudits?' + query.toString());
    if (response.status === 404) return [];
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Broker coverage audit history could not be listed.');
    const body = await response.json() as { documents?: any[] };
    return (body.documents || []).map(doc => fromDocument(doc));
  }

  async function listIntegrityAudits(options: { limit?: number } = {}): Promise<Record<string, any>[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 20)));
    const query = new URLSearchParams({ pageSize: String(limit), orderBy: 'startedAt desc' });
    const response = await request('/alpacaExecutionIntegrityAudits?' + query.toString());
    if (response.status === 404) return [];
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Integrity audit history could not be listed.');
    const body = await response.json() as { documents?: any[] };
    return (body.documents || []).map(doc => fromDocument(doc));
  }

  async function listTrackedOrders(): Promise<TrackedExecutionOrder[]> {
    const orders: TrackedExecutionOrder[] = [];
    const seenTokens = new Set<string>();
    let pageToken = '';
    for (let page = 0; page < 10_000; page++) {
      const query = new URLSearchParams({ pageSize: '1000' });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await request(`/alpacaExecutionOrderIndex?${query.toString()}`);
      if (response.status === 404 && page === 0) return [];
      if (!response.ok) throw new ExecutionLedgerUnavailableError('Tracked execution orders could not be listed.');
      const body = await response.json() as { documents?: any[]; nextPageToken?: string };
      for (const doc of body.documents || []) {
        const item = fromDocument(doc);
        if (item.clientOrderId && item.symbol) orders.push(item as TrackedExecutionOrder);
      }
      const next = body.nextPageToken || '';
      if (!next) return orders;
      if (seenTokens.has(next)) throw new ExecutionLedgerUnavailableError('Firestore returned a repeated order-index page token.');
      seenTokens.add(next);
      pageToken = next;
    }
    throw new ExecutionLedgerUnavailableError('Tracked execution order index exceeded the safe pagination limit.');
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
    const ownerKey = createHash('sha256').update(ownerId).digest('hex');
    const eventCollection = `alpacaOptionLifecycleEvents_${ownerKey}`;
    const syncCollection = `alpacaOptionLifecycleSyncRuns_${ownerKey}`;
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

    const eventRows = [...normalized.values()].map((event) => ({
      // Keep the legacy ID for the primary option event so existing schema-v1
      // records remain idempotent; OPTRD is a sibling row and gets its own key.
      documentId: event.activityType === 'OPTRD' || event.activityType === 'OPCA'
        ? createHash('sha256').update(String(event.activityKey)).digest('hex')
        : createHash('sha256').update(String(event.activityId)).digest('hex'),
      event,
    }));
    let insertedCount = 0;
    let duplicateCount = 0;

    const persistBatch = async (batch: typeof eventRows): Promise<void> => {
      let pending = batch;
      for (let attempt = 0; attempt < 4 && pending.length > 0; attempt++) {
        const response = await request(':commit', {
          method: 'POST',
          body: JSON.stringify({
            writes: pending.map(({ documentId, event }) => ({
              update: {
                name: `${databaseRoot}/${eventCollection}/${documentId}`,
                fields: fields(event),
              },
              currentDocument: { exists: false },
            })),
          }),
        });
        if (response.ok) {
          insertedCount += pending.length;
          return;
        }
        const failure = response.status === 400
          ? await response.clone().json().catch(() => null) as any
          : null;
        const conflict = response.status === 409 || response.status === 412 ||
          failure?.error?.status === 'ALREADY_EXISTS' ||
          failure?.error?.status === 'FAILED_PRECONDITION';
        if (!conflict) throw new ExecutionLedgerUnavailableError('Option lifecycle event batch could not be persisted.');

        const missing: typeof eventRows = [];
        for (const item of pending) {
          const existingResponse = await request(`/${eventCollection}/${item.documentId}`);
          if (existingResponse.ok) {
            const existing = fromDocument(await existingResponse.json());
            const legacyPayload = {
              schemaVersion: 1,
              activityId: item.event.activityId,
              activityType: item.event.activityType,
              date: item.event.date,
              symbol: item.event.symbol,
              qty: item.event.qty,
              netAmount: item.event.netAmount,
              price: item.event.price,
              status: item.event.status,
              description: item.event.description,
              source: item.event.source,
            };
            const matchesLegacy = existing.schemaVersion === 1 &&
              existing.eventDigest === digestShadowInput(legacyPayload);
            const matchesCurrent = existing.schemaVersion === 2 &&
              existing.eventDigest === item.event.eventDigest &&
              existing.activityKey === item.event.activityKey;
            if ((!matchesLegacy && !matchesCurrent) ||
                existing.activityId !== item.event.activityId ||
                existing.ownerId !== ownerId) {
              throw new ExecutionLedgerConflictError('An immutable Alpaca option lifecycle activity changed after it was first recorded.');
            }
            duplicateCount++;
          } else if (existingResponse.status === 404) {
            missing.push(item);
          } else {
            throw new ExecutionLedgerUnavailableError('Option lifecycle duplicate verification failed.');
          }
        }
        pending = missing;
      }
      if (pending.length > 0) {
        throw new ExecutionLedgerUnavailableError('Option lifecycle event persistence exceeded the conflict retry limit.');
      }
    };

    for (let offset = 0; offset < eventRows.length; offset += 200) {
      await persistBatch(eventRows.slice(offset, offset + 200));
    }

    const eventDigests = eventRows.map(item => item.event.eventDigest).sort();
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
      uniqueEventCount: eventRows.length,
      eventDigest: digestShadowInput(eventDigests),
    };
    const syncRecord = { ...syncPayload, syncDigest: digestShadowInput(syncPayload) };
    const syncPath = `/${syncCollection}/${syncId}`;
    const syncResponse = await request(':commit', {
      method: 'POST',
      body: JSON.stringify({
        writes: [{
          update: { name: databaseRoot + syncPath, fields: fields(syncRecord) },
          currentDocument: { exists: false },
        }],
      }),
    });
    if (!syncResponse.ok) {
      const existingResponse = await request(syncPath);
      if (!existingResponse.ok) {
        throw new ExecutionLedgerUnavailableError('Option lifecycle sync manifest could not be persisted.');
      }
      const existing = fromDocument(await existingResponse.json());
      if (existing.syncDigest !== syncRecord.syncDigest) {
        throw new ExecutionLedgerConflictError('An immutable option lifecycle sync manifest changed after it was first recorded.');
      }
    }

    return {
      syncId,
      fetchedAt,
      receivedCount: input.activities.length,
      uniqueEventCount: eventRows.length,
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
  ): Promise<{ events: Record<string, any>[]; nextPageToken: string | null }> {
    if (!ownerId || ownerId.length > 256) throw new Error('Invalid option lifecycle owner ID.');
    const ownerKey = createHash('sha256').update(ownerId).digest('hex');
    const collection = `alpacaOptionLifecycleEvents_${ownerKey}`;
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit || 100)));
    const query = new URLSearchParams({ pageSize: String(limit), orderBy: 'date desc' });
    if (options.pageToken) query.set('pageToken', options.pageToken);
    const response = await request(`/${collection}?${query.toString()}`);
    if (response.status === 404) return { events: [], nextPageToken: null };
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Option lifecycle event history could not be listed.');
    const body = await response.json() as { documents?: any[]; nextPageToken?: string };
    const events = (body.documents || []).map((document) => fromDocument(document));
    for (let index = 0; index < events.length; index++) {
      const event = events[index];
      const documentId = String(body.documents?.[index]?.name || '').split('/').pop();
      const activityKey = String(event.activityKey || [event.activityId, event.activityType, event.symbol].join('|'));
      const schemaVersion = Number(event.schemaVersion || 1);
      const payload = schemaVersion === 1 ? {
        schemaVersion: 1,
        activityId: event.activityId,
        activityType: event.activityType,
        date: event.date,
        symbol: event.symbol,
        qty: event.qty,
        netAmount: event.netAmount,
        price: event.price,
        status: event.status,
        description: event.description,
        source: event.source,
      } : {
        schemaVersion: 2,
        activityKey,
        activityId: event.activityId,
        activityType: event.activityType,
        activitySubType: event.activitySubType || '',
        date: event.date,
        symbol: event.symbol,
        qty: event.qty,
        netAmount: event.netAmount,
        price: event.price,
        status: event.status,
        description: event.description,
        source: event.source,
      };
      const expectedDocumentId = schemaVersion === 1 || !['OPTRD', 'OPCA'].includes(String(event.activityType))
        ? createHash('sha256').update(String(event.activityId || '')).digest('hex')
        : createHash('sha256').update(activityKey).digest('hex');
      if (event.ownerId !== ownerId || documentId !== expectedDocumentId ||
          ![1, 2].includes(schemaVersion) || event.source !== 'ALPACA_PAPER_ACCOUNT_ACTIVITY' ||
          event.eventDigest !== digestShadowInput(payload)) {
        throw new ExecutionLedgerUnavailableError('Option lifecycle event history failed immutable integrity verification.');
      }
      event.activityKey = activityKey;
    }
    return { events, nextPageToken: body.nextPageToken || null };
  }

  async function listAllOptionLifecycleActivities(
    ownerId: string,
    options: { maxPages?: number; maxRecords?: number } = {},
  ): Promise<{ events: Record<string, any>[]; complete: boolean; nextPageToken: string | null }> {
    const maxPages = Math.max(1, Math.min(100, Math.floor(options.maxPages || 100)));
    const maxRecords = Math.max(1, Math.min(50_000, Math.floor(options.maxRecords || 50_000)));
    const events: Record<string, any>[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const result = await listOptionLifecycleActivities(ownerId, { limit: 500, pageToken });
      events.push(...result.events);
      if (!result.nextPageToken) return { events, complete: true, nextPageToken: null };
      if (events.length >= maxRecords || seenTokens.has(result.nextPageToken)) {
        return { events: events.slice(0, maxRecords), complete: false, nextPageToken: result.nextPageToken };
      }
      seenTokens.add(result.nextPageToken);
      pageToken = result.nextPageToken;
    }
    return { events: events.slice(0, maxRecords), complete: false, nextPageToken: pageToken || null };
  }

  async function listOptionLifecycleSyncRuns(
    ownerId: string,
    options: { limit?: number; pageToken?: string } = {},
  ): Promise<{ syncRuns: Record<string, any>[]; nextPageToken: string | null }> {
    if (!ownerId || ownerId.length > 256) throw new Error('Invalid option lifecycle owner ID.');
    const ownerKey = createHash('sha256').update(ownerId).digest('hex');
    const collection = `alpacaOptionLifecycleSyncRuns_${ownerKey}`;
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 20)));
    const query = new URLSearchParams({ pageSize: String(limit), orderBy: 'fetchedAt desc' });
    if (options.pageToken) query.set('pageToken', options.pageToken);
    const response = await request(`/${collection}?${query.toString()}`);
    if (response.status === 404) return { syncRuns: [], nextPageToken: null };
    if (!response.ok) throw new ExecutionLedgerUnavailableError('Option lifecycle sync history could not be listed.');
    const body = await response.json() as { documents?: any[]; nextPageToken?: string };
    const syncRuns = (body.documents || []).map((document) => fromDocument(document));
    for (let index = 0; index < syncRuns.length; index++) {
      const run = syncRuns[index];
      const documentId = String(body.documents?.[index]?.name || '').split('/').pop();
      const payload = {
        schemaVersion: run.schemaVersion,
        syncId: run.syncId,
        ownerId: run.ownerId,
        source: run.source,
        mode: run.mode,
        fetchedAt: run.fetchedAt,
        historyComplete: run.historyComplete,
        historyError: run.historyError,
        receivedCount: run.receivedCount,
        uniqueEventCount: run.uniqueEventCount,
        eventDigest: run.eventDigest,
      };
      if (run.ownerId !== ownerId || run.mode !== 'PAPER' ||
          documentId !== run.syncId || run.syncDigest !== digestShadowInput(payload)) {
        throw new ExecutionLedgerUnavailableError('Option lifecycle sync history failed immutable integrity verification.');
      }
    }
    return { syncRuns, nextPageToken: body.nextPageToken || null };
  }

  return { recordOptionLifecycleActivities, listOptionLifecycleActivities, listAllOptionLifecycleActivities, listOptionLifecycleSyncRuns, append, readEvents, listTrackedOrders, listTrackedOrdersPage, recordIntegrityAudit, listIntegrityAudits, recordCoverageAudit, listCoverageAudits, backfillTrackedOrderIndex, getTradingControl, setTradingControl, getBotPortfolioState, setBotPortfolioState, recordBotShadowRun, listBotShadowRuns, getBotShadowReplayInputs, acquireAccountRiskLease, isAccountRiskLeaseValid, releaseAccountRiskLease, reserveAccountRiskReservation, listAccountRiskReservations, setAccountRiskReservationStatus, removeAccountRiskReservationUnderLease, resolveAccountRiskReservation, acquireTradingCycleLease, renewTradingCycleLease, isTradingCycleLeaseValid, releaseTradingCycleLease, acquireReconciliationLease, renewReconciliationLease, releaseReconciliationLease, recordReconciliationRun, listReconciliationRuns, upsertOperationalAlert, resolveOperationalAlert, listOperationalAlerts };
}
