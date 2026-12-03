import { createHash, createSign } from 'node:crypto';
import type { AlpacaOptionContractItem, AlpacaOptionSnapshotItem } from './alpaca.ts';

export const OPRA_RECORDER_SCHEMA_VERSION = '1.0.0' as const;

export const DEFAULT_OPRA_UNIVERSE_15 = [
  'SPY',
  'QQQ',
  'IWM',
  'AAPL',
  'MSFT',
  'NVDA',
  'AMD',
  'AMZN',
  'META',
  'GOOGL',
  'TSLA',
  'JPM',
  'XLF',
  'SMH',
  'GLD',
] as const;

export const EXTENDED_OPRA_UNIVERSE_25 = [
  ...DEFAULT_OPRA_UNIVERSE_15,
  'AVGO',
  'LLY',
  'XLE',
  'XLV',
  'TLT',
  'SLV',
  'UNH',
  'NFLX',
  'BAC',
  'COIN',
] as const;

export type OpraSessionSlot = 'OPEN' | 'MIDDAY' | 'CLOSE' | 'MANUAL';
export type OpraDataQualityStatus = 'OK' | 'PARTIAL' | 'INDICATIVE_ONLY' | 'STALE_OR_INCOMPLETE';

export interface CanonicalOpraContractSnapshot {
  occSymbol: string;
  underlyingSymbol: string;
  optionType: 'CALL' | 'PUT';
  expirationDate: string;
  strikePrice: number;
  dte: number;
  moneynessPct: number;
  feed: 'opra' | 'indicative';
  calibrationEligible: boolean;
  bidPrice: number | null;
  askPrice: number | null;
  bidSize: number;
  askSize: number;
  spreadPercent: number | null;
  quoteTimestamp: string | null;
  quoteAgeMs: number | null;
  quoteStatus: AlpacaOptionSnapshotItem['quoteStatus'];
  impliedVolatility: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  openInterest: number | null;
  closePrice: number | null;
  tradable: boolean;
  contractMetadataTimestamp: string;
  underlyingPrice: number;
  underlyingSource: string;
  underlyingTimestamp: string;
}

export interface OpraUniverseSessionRecord {
  schemaVersion: typeof OPRA_RECORDER_SCHEMA_VERSION;
  recordId: string;
  nyDate: string;
  sessionSlot: OpraSessionSlot;
  capturedAt: string;
  feed: 'opra' | 'indicative' | 'MIXED';
  requestedUnderlyings: string[];
  dteRange: { min: number; max: number };
  moneynessBandPct: number;
  calibrationEligible: boolean;
  calibrationExclusionReasons: string[];
  dataQualityStatus: OpraDataQualityStatus;
  snapshotCount: number;
  batchCount: number;
  contracts: CanonicalOpraContractSnapshot[];
  errors: Array<{ underlying: string; error: string }>;
  duplicateOfDigest: string | null;
  canonicalSha256: string;
}

export interface UnderlyingSpotQuote {
  symbol: string;
  price: number;
  source: string;
  timestamp: string;
}

export interface OpraRecorderDependencies {
  getUnderlyingSpot: (symbol: string) => Promise<UnderlyingSpotQuote>;
  getOptionContracts: (params: {
    underlying: string;
    type: 'put' | 'call';
    minDte: number;
    maxDte: number;
    minStrike?: number;
    maxStrike?: number;
    limit?: number;
  }) => Promise<AlpacaOptionContractItem[]>;
  getOptionSnapshots: (params: {
    symbols: string[];
    feed: 'opra' | 'indicative';
  }) => Promise<{ feed: 'opra' | 'indicative'; fetchedAt: string; snapshots: AlpacaOptionSnapshotItem[] }>;
  store: OpraSnapshotStore;
  now?: () => number;
}

export interface OpraSnapshotStore {
  saveIfAbsent: (
    record: OpraUniverseSessionRecord,
  ) => Promise<{ saved: boolean; duplicate: boolean; existingRecordId?: string; record: OpraUniverseSessionRecord }>;
  listRecords: (limit?: number) => Promise<OpraUniverseSessionRecord[]>;
  getRecord: (recordId: string) => Promise<OpraUniverseSessionRecord | null>;
}

export interface RecordOpraUniverseOptions {
  symbols?: string[];
  feed?: 'opra' | 'indicative';
  minDte?: number;
  maxDte?: number;
  moneynessBandPct?: number;
  sessionSlot?: OpraSessionSlot;
  maxContractsPerUnderlyingSide?: number;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Non-finite number in canonical OPRA snapshot.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return '{' + entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',') + '}';
  }
  throw new Error('Unsupported value in canonical OPRA snapshot.');
}

export function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function resolveNewYorkSessionSlot(nowMs: number = Date.now()): {
  nyDate: string;
  slot: OpraSessionSlot;
} {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const nyDate = `${map.year}-${map.month}-${map.day}`;
  const hour = Number(map.hour ?? 0) % 24;
  const minute = Number(map.minute ?? 0);
  const totalMinutes = hour * 60 + minute;

  let slot: OpraSessionSlot = 'MANUAL';
  if (totalMinutes >= 9 * 60 + 30 && totalMinutes < 11 * 60 + 15) {
    slot = 'OPEN';
  } else if (totalMinutes >= 11 * 60 + 15 && totalMinutes < 14 * 60 + 30) {
    slot = 'MIDDAY';
  } else if (totalMinutes >= 14 * 60 + 30 && totalMinutes <= 16 * 60 + 15) {
    slot = 'CLOSE';
  }

  return { nyDate, slot };
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function daysToExpiry(expirationDate: string, nowMs: number): number {
  const expiryMs = Date.parse(`${expirationDate}T21:00:00.000Z`);
  if (!Number.isFinite(expiryMs)) return -1;
  return Math.max(0, Math.round((expiryMs - nowMs) / 86_400_000));
}

function normalizeUnderlyings(input?: string[]): string[] {
  const raw = Array.isArray(input) && input.length > 0 ? input : [...DEFAULT_OPRA_UNIVERSE_15];
  return [
    ...new Set(
      raw
        .map((s) => String(s || '').trim().toUpperCase())
        .filter((s) => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s)),
    ),
  ].slice(0, 25);
}

export function verifyOpraSnapshotRecord(record: OpraUniverseSessionRecord): boolean {
  if (!record || record.schemaVersion !== OPRA_RECORDER_SCHEMA_VERSION) return false;
  if (!/^[a-f0-9]{64}$/.test(record.canonicalSha256)) return false;
  const { canonicalSha256, duplicateOfDigest: _dup, ...payload } = record;
  try {
    return sha256Canonical(payload) === canonicalSha256;
  } catch {
    return false;
  }
}

export function createInMemoryOpraSnapshotStore(): OpraSnapshotStore {
  const byId = new Map<string, OpraUniverseSessionRecord>();
  const idByDigest = new Map<string, string>();
  const orderedIds: string[] = [];

  return {
    async saveIfAbsent(record) {
      const existingById = byId.get(record.recordId);
      if (existingById) {
        return {
          saved: false,
          duplicate: true,
          existingRecordId: existingById.recordId,
          record: existingById,
        };
      }
      const existingIdForDigest = idByDigest.get(record.canonicalSha256);
      if (existingIdForDigest) {
        const existingRecord = byId.get(existingIdForDigest)!;
        return {
          saved: false,
          duplicate: true,
          existingRecordId: existingRecord.recordId,
          record: existingRecord,
        };
      }
      const frozen = structuredClone(record);
      byId.set(frozen.recordId, frozen);
      idByDigest.set(frozen.canonicalSha256, frozen.recordId);
      orderedIds.unshift(frozen.recordId);
      return { saved: true, duplicate: false, record: frozen };
    },
    async listRecords(limit = 30) {
      const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
      return orderedIds.slice(0, safeLimit).map((id) => structuredClone(byId.get(id)!));
    },
    async getRecord(recordId) {
      const found = byId.get(recordId);
      return found ? structuredClone(found) : null;
    },
  };
}

type ServiceAccount = { client_email: string; private_key: string; token_uri?: string };

export function createFirestoreOpraSnapshotStore(options: {
  projectId: string;
  databaseId?: string;
  serviceAccountJson: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): OpraSnapshotStore {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  let account: ServiceAccount;
  try {
    account = JSON.parse(options.serviceAccountJson);
    if (!account.client_email || !account.private_key) {
      throw new Error('Missing service account credentials.');
    }
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is invalid for OPRA snapshot store.');
  }

  const databaseId = options.databaseId || '(default)';
  const resourceRoot = `projects/${options.projectId}/databases/${databaseId}/documents`;
  const root = `https://firestore.googleapis.com/v1/${resourceRoot}`;
  let cachedToken = '';
  let tokenExpiresAt = 0;

  async function accessToken(): Promise<string> {
    if (cachedToken && now() < tokenExpiresAt - 60_000) return cachedToken;
    const issuedAt = Math.floor(now() / 1000);
    const tokenUri = account.token_uri || 'https://oauth2.googleapis.com/token';
    const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url');
    const unsigned =
      b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) +
      '.' +
      b64(
        JSON.stringify({
          iss: account.client_email,
          scope: 'https://www.googleapis.com/auth/datastore',
          aud: tokenUri,
          iat: issuedAt,
          exp: issuedAt + 3600,
        }),
      );
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    signer.end();
    const assertion = `${unsigned}.${signer.sign(account.private_key, 'base64url')}`;
    const res = await fetchImpl(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error('Google OAuth unavailable for OPRA snapshot store.');
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('Missing access token for OPRA snapshot store.');
    cachedToken = body.access_token;
    tokenExpiresAt = now() + Math.max(60, body.expires_in || 3600) * 1000;
    return cachedToken;
  }

  async function firestoreRequest(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await accessToken();
    return fetchImpl(`${root}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
      signal: init.signal || AbortSignal.timeout(10_000),
    });
  }

  return {
    async saveIfAbsent(record) {
      const docPath = `/opraForwardSnapshots/${encodeURIComponent(record.recordId)}`;
      const existing = await firestoreRequest(docPath);
      if (existing.ok) {
        const json = (await existing.json()) as { fields?: { recordJson?: { stringValue?: string } } };
        const parsed = json.fields?.recordJson?.stringValue
          ? (JSON.parse(json.fields.recordJson.stringValue) as OpraUniverseSessionRecord)
          : record;
        return { saved: false, duplicate: true, existingRecordId: parsed.recordId, record: parsed };
      }
      if (existing.status !== 404) {
        throw new Error(`OPRA snapshot lookup failed with HTTP ${existing.status}.`);
      }

      const payloadJson = JSON.stringify(record);
      const createRes = await firestoreRequest(
        `/opraForwardSnapshots?documentId=${encodeURIComponent(record.recordId)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            fields: {
              recordId: { stringValue: record.recordId },
              nyDate: { stringValue: record.nyDate },
              sessionSlot: { stringValue: record.sessionSlot },
              capturedAt: { stringValue: record.capturedAt },
              feed: { stringValue: record.feed },
              calibrationEligible: { booleanValue: record.calibrationEligible },
              dataQualityStatus: { stringValue: record.dataQualityStatus },
              canonicalSha256: { stringValue: record.canonicalSha256 },
              snapshotCount: { integerValue: String(record.snapshotCount) },
              recordJson: { stringValue: payloadJson },
            },
          }),
        },
      );
      if (createRes.status === 409) {
        return { saved: false, duplicate: true, existingRecordId: record.recordId, record };
      }
      if (!createRes.ok) {
        throw new Error(`Failed to persist immutable OPRA snapshot (HTTP ${createRes.status}).`);
      }
      return { saved: true, duplicate: false, record };
    },
    async listRecords(limit = 30) {
      const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
      const res = await firestoreRequest(`/opraForwardSnapshots?pageSize=${safeLimit}&orderBy=capturedAt%20desc`);
      if (!res.ok) return [];
      const json = (await res.json()) as {
        documents?: Array<{ fields?: { recordJson?: { stringValue?: string } } }>;
      };
      return (json.documents || [])
        .map((doc) => {
          try {
            return doc.fields?.recordJson?.stringValue
              ? (JSON.parse(doc.fields.recordJson.stringValue) as OpraUniverseSessionRecord)
              : null;
          } catch {
            return null;
          }
        })
        .filter((item): item is OpraUniverseSessionRecord => item !== null)
        .sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));
    },
    async getRecord(recordId) {
      const res = await firestoreRequest(`/opraForwardSnapshots/${encodeURIComponent(recordId)}`);
      if (!res.ok) return null;
      const doc = (await res.json()) as { fields?: { recordJson?: { stringValue?: string } } };
      if (!doc.fields?.recordJson?.stringValue) return null;
      return JSON.parse(doc.fields.recordJson.stringValue) as OpraUniverseSessionRecord;
    },
  };
}

export function createOpraForwardSnapshotRecorder(deps: OpraRecorderDependencies) {
  const now = deps.now ?? Date.now;

  async function recordSession(options: RecordOpraUniverseOptions = {}) {
    const startedMs = now();
    const capturedAt = new Date(startedMs).toISOString();
    const nyClock = resolveNewYorkSessionSlot(startedMs);
    const sessionSlot: OpraSessionSlot = options.sessionSlot ?? nyClock.slot;
    const requestedFeed: 'opra' | 'indicative' = options.feed === 'indicative' ? 'indicative' : 'opra';
    const minDte = Math.max(3, Math.min(30, Math.floor(options.minDte ?? 3)));
    const maxDte = Math.max(minDte + 1, Math.min(90, Math.floor(options.maxDte ?? 60)));
    const moneynessBandPct = Math.max(0.05, Math.min(0.4, Number(options.moneynessBandPct ?? 0.25)));
    const maxContractsPerSide = Math.max(
      2,
      Math.min(40, Math.floor(options.maxContractsPerUnderlyingSide ?? 15)),
    );
    const requestedUnderlyings = normalizeUnderlyings(options.symbols);

    const errors: Array<{ underlying: string; error: string }> = [];
    const contractMetadataBySymbol = new Map<
      string,
      {
        contract: AlpacaOptionContractItem;
        spot: UnderlyingSpotQuote;
        contractMetadataTimestamp: string;
        dte: number;
        moneynessPct: number;
      }
    >();

    for (const underlying of requestedUnderlyings) {
      let spot: UnderlyingSpotQuote;
      try {
        spot = await deps.getUnderlyingSpot(underlying);
        if (!Number.isFinite(spot.price) || spot.price <= 0) {
          throw new Error(`Invalid underlying spot price for ${underlying}.`);
        }
      } catch (err) {
        errors.push({
          underlying,
          error: err instanceof Error ? err.message.slice(0, 200) : 'SPOT_PRICE_UNAVAILABLE',
        });
        continue;
      }

      const minStrike = Number((spot.price * (1 - moneynessBandPct)).toFixed(2));
      const maxStrike = Number((spot.price * (1 + moneynessBandPct)).toFixed(2));

      for (const optionType of ['put', 'call'] as const) {
        try {
          const contracts = await deps.getOptionContracts({
            underlying,
            type: optionType,
            minDte,
            maxDte,
            minStrike,
            maxStrike,
            limit: 100,
          });
          const contractTimestamp = new Date(now()).toISOString();
          const filtered = contracts
            .filter((contract) => {
              if (!contract.tradable) return false;
              const dte = daysToExpiry(contract.expiration_date, startedMs);
              if (dte < minDte || dte > maxDte) return false;
              const strike = Number(contract.strike_price);
              if (!Number.isFinite(strike) || strike <= 0) return false;
              const moneynessPct = Math.abs(strike - spot.price) / spot.price;
              return moneynessPct <= moneynessBandPct;
            })
            .sort((a, b) => {
              const distA = Math.abs(a.strike_price - spot.price);
              const distB = Math.abs(b.strike_price - spot.price);
              if (distA !== distB) return distA - distB;
              return a.expiration_date.localeCompare(b.expiration_date);
            })
            .slice(0, maxContractsPerSide);

          for (const contract of filtered) {
            const sym = contract.symbol.toUpperCase();
            const dte = daysToExpiry(contract.expiration_date, startedMs);
            const moneynessPct = Number(((contract.strike_price - spot.price) / spot.price).toFixed(4));
            contractMetadataBySymbol.set(sym, {
              contract,
              spot,
              contractMetadataTimestamp: contractTimestamp,
              dte,
              moneynessPct,
            });
          }
        } catch (err) {
          errors.push({
            underlying,
            error: `${optionType.toUpperCase()}: ${err instanceof Error ? err.message.slice(0, 180) : 'CONTRACT_FETCH_FAILED'}`,
          });
        }
      }
    }

    const occSymbols = [...contractMetadataBySymbol.keys()].sort();
    const batches = chunkArray(occSymbols, 100);
    const snapshotBySymbol = new Map<string, AlpacaOptionSnapshotItem>();
    const observedFeeds = new Set<'opra' | 'indicative'>();

    for (const batch of batches) {
      const response = await deps.getOptionSnapshots({
        symbols: batch,
        feed: requestedFeed,
      });
      observedFeeds.add(response.feed);
      for (const snap of response.snapshots) {
        observedFeeds.add(snap.feed);
        snapshotBySymbol.set(snap.symbol.toUpperCase(), snap);
      }
    }

    const canonicalContracts: CanonicalOpraContractSnapshot[] = occSymbols.map((sym) => {
      const meta = contractMetadataBySymbol.get(sym)!;
      const snap = snapshotBySymbol.get(sym);
      const effectiveFeed = snap?.feed ?? requestedFeed;
      const quoteStatus = snap?.quoteStatus ?? 'MISSING';
      const bidPrice = snap?.bidPrice ?? null;
      const askPrice = snap?.askPrice ?? null;
      const bidSize = snap?.bidSize ?? 0;
      const askSize = snap?.askSize ?? 0;
      // Indicative quotes are strictly excluded from OPRA spread/liquidity calibration.
      const calibrationEligible =
        effectiveFeed === 'opra' &&
        quoteStatus === 'FRESH' &&
        bidPrice !== null &&
        askPrice !== null &&
        bidPrice > 0 &&
        askPrice >= bidPrice &&
        bidSize > 0 &&
        askSize > 0;

      return {
        occSymbol: sym,
        underlyingSymbol: meta.contract.underlying_symbol.toUpperCase(),
        optionType: meta.contract.type === 'call' ? 'CALL' : 'PUT',
        expirationDate: meta.contract.expiration_date,
        strikePrice: Number(meta.contract.strike_price),
        dte: meta.dte,
        moneynessPct: meta.moneynessPct,
        feed: effectiveFeed,
        calibrationEligible,
        bidPrice,
        askPrice,
        bidSize,
        askSize,
        spreadPercent: snap?.spreadPercent ?? null,
        quoteTimestamp: snap?.quoteTimestamp ?? null,
        quoteAgeMs: snap?.quoteAgeMs ?? null,
        quoteStatus,
        impliedVolatility: snap?.impliedVolatility ?? null,
        delta: snap?.delta ?? null,
        gamma: snap?.gamma ?? null,
        theta: snap?.theta ?? null,
        vega: snap?.vega ?? null,
        openInterest: meta.contract.open_interest ?? null,
        closePrice: meta.contract.close_price ?? null,
        tradable: meta.contract.tradable,
        contractMetadataTimestamp: meta.contractMetadataTimestamp,
        underlyingPrice: Number(meta.spot.price),
        underlyingSource: meta.spot.source,
        underlyingTimestamp: meta.spot.timestamp,
      };
    });

    const resolvedFeed: OpraUniverseSessionRecord['feed'] =
      observedFeeds.size > 1
        ? 'MIXED'
        : observedFeeds.has('indicative') || requestedFeed === 'indicative'
          ? 'indicative'
          : 'opra';

    const calibrationExclusionReasons: string[] = [];
    if (resolvedFeed === 'indicative') {
      calibrationExclusionReasons.push('INDICATIVE_FEED_EXCLUDED_FROM_OPRA_CALIBRATION');
    } else if (resolvedFeed === 'MIXED') {
      calibrationExclusionReasons.push('MIXED_FEED_CONTAINS_INDICATIVE_QUOTES');
    }
    const eligibleCount = canonicalContracts.filter((c) => c.calibrationEligible).length;
    if (canonicalContracts.length === 0) {
      calibrationExclusionReasons.push('NO_ELIGIBLE_CONTRACTS_CAPTURED');
    } else if (eligibleCount === 0 && resolvedFeed === 'opra') {
      calibrationExclusionReasons.push('ALL_OPRA_QUOTES_STALE_OR_MISSING_OR_INVALID');
    }

    let dataQualityStatus: OpraDataQualityStatus = 'OK';
    if (resolvedFeed === 'indicative') {
      dataQualityStatus = 'INDICATIVE_ONLY';
    } else if (canonicalContracts.length === 0 || eligibleCount === 0) {
      dataQualityStatus = 'STALE_OR_INCOMPLETE';
    } else if (errors.length > 0 || eligibleCount < canonicalContracts.length || resolvedFeed === 'MIXED') {
      dataQualityStatus = 'PARTIAL';
    }

    const hashBodyBase = {
      schemaVersion: OPRA_RECORDER_SCHEMA_VERSION,
      nyDate: nyClock.nyDate,
      sessionSlot,
      capturedAt,
      feed: resolvedFeed,
      requestedUnderlyings,
      dteRange: { min: minDte, max: maxDte },
      moneynessBandPct,
      calibrationEligible: resolvedFeed === 'opra' && eligibleCount > 0,
      calibrationExclusionReasons,
      dataQualityStatus,
      snapshotCount: canonicalContracts.length,
      batchCount: batches.length,
      contracts: canonicalContracts,
      errors,
    };

    const preDigestForId = sha256Canonical(hashBodyBase);
    const recordId = `${nyClock.nyDate}_${sessionSlot}_${preDigestForId.slice(0, 12)}`;
    const payloadWithId = { ...hashBodyBase, recordId };
    const canonicalSha256 = sha256Canonical(payloadWithId);

    const existingList = await deps.store.listRecords(50);
    const existingByDigest = existingList.find((r) => r.canonicalSha256 === canonicalSha256);

    const record: OpraUniverseSessionRecord = {
      ...payloadWithId,
      duplicateOfDigest: existingByDigest ? existingByDigest.canonicalSha256 : null,
      canonicalSha256,
    };

    const saved = await deps.store.saveIfAbsent(record);
    return {
      ...saved,
      eligibleForCalibrationCount: eligibleCount,
      indicativeExcludedCount: canonicalContracts.filter((c) => c.feed === 'indicative').length,
    };
  }

  return { recordSession };
}
