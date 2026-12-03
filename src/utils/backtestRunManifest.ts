import type { BacktestCostModel, BacktestResult } from './backtestEngine.ts';
import type { Candle } from './trullasStrategy.ts';

export interface BacktestDataProvenance {
  provider: string;
  snapshotId: string;
  retrievedAt: string;
  lastBarAt: string;
  isComplete: boolean;
  isStale: boolean;
  adjustmentMode: 'RAW' | 'SPLIT_ADJUSTED' | 'TOTAL_RETURN';
}

export interface BacktestRunManifestInput {
  result: Pick<
    BacktestResult,
    | 'symbol'
    | 'timeframe'
    | 'range'
    | 'config'
    | 'candleCount'
    | 'candles'
    | 'trades'
    | 'metrics'
    | 'grossTotalPnl'
    | 'totalFeeDragDollars'
    | 'ruleAttribution'
  >;
  runId: string;
  createdAt: string;
  strategyVersion: string;
  simulatorVersion: string;
  marketUniverse: string[];
  dataProvenance: BacktestDataProvenance;
}

export interface BacktestRunManifest {
  schemaVersion: 1;
  runId: string;
  createdAt: string;
  symbol: string;
  timeframe: string;
  requestedRange: string;
  candleCount: number;
  firstCandleAt: string;
  lastCandleAt: string;
  marketUniverse: string[];
  dataProvenance: BacktestDataProvenance;
  dataQualityEligible: boolean;
  dataQualityReasons: string[];
  strategy: {
    mode: string;
    version: string;
    strategyHash: string;
  };
  simulator: {
    version: string;
  };
  configurationHash: string;
  costModel: {
    version: number;
    costModelHash: string;
  };
  marketUniverseHash: string;
  datasetHash: string;
  metricsHash: string;
  tradeLedgerHash: string;
  resultDigest: string;
  manifestDigest: string;
}

export interface BacktestManifestVerification {
  valid: boolean;
  reason:
    | 'VALID'
    | 'MALFORMED_MANIFEST'
    | 'UNSUPPORTED_SCHEMA'
    | 'INVALID_HASH_FORMAT'
    | 'DIGEST_MISMATCH'
    | 'CRYPTO_UNAVAILABLE';
}

const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_MANIFEST_CANDLES = 1_000_000;
const MAX_MANIFEST_TRADES = 100_000;
const MAX_UNIVERSE_SYMBOLS = 5_000;
const SYMBOL_REGEX = /^[A-Z][A-Z0-9.\-]{0,14}$/;
const HASH_FIELD_NAMES = [
  'configurationHash',
  'marketUniverseHash',
  'datasetHash',
  'metricsHash',
  'tradeLedgerHash',
  'resultDigest',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Canonical JSON serializer:
 * - object keys are sorted lexicographically;
 * - array order is preserved;
 * - undefined object properties are omitted;
 * - undefined array elements, cycles, class instances and non-finite numbers fail closed.
 */
export function canonicalizeBacktestManifestValue(value: unknown): string {
  const active = new WeakSet<object>();

  const visit = (item: unknown, path: string): string => {
    if (item === null) return 'null';
    if (typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item);
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) {
        throw new Error(`Backtest manifest cannot canonicalize a non-finite number at ${path}.`);
      }
      return Object.is(item, -0) ? '0' : JSON.stringify(item);
    }
    if (typeof item === 'undefined' || typeof item === 'function' ||
        typeof item === 'symbol' || typeof item === 'bigint') {
      throw new Error(`Backtest manifest contains an unsupported value at ${path}.`);
    }
    if (typeof item !== 'object') {
      throw new Error(`Backtest manifest contains an unsupported value at ${path}.`);
    }
    if (active.has(item)) {
      throw new Error(`Backtest manifest contains a cyclic reference at ${path}.`);
    }
    active.add(item);
    try {
      if (Array.isArray(item)) {
        const elements = item.map((element, index) => {
          if (element === undefined) {
            throw new Error(`Backtest manifest array contains undefined at ${path}[${index}].`);
          }
          return visit(element, `${path}[${index}]`);
        });
        return `[${elements.join(',')}]`;
      }
      if (!isPlainObject(item)) {
        throw new Error(`Backtest manifest supports only plain objects at ${path}.`);
      }
      if (Object.getOwnPropertySymbols(item).length > 0) {
        throw new Error(`Backtest manifest object contains symbol keys at ${path}.`);
      }
      const fields = Object.keys(item)
        .filter(key => (item as Record<string, unknown>)[key] !== undefined)
        .sort()
        .map(key => {
          const fieldValue = (item as Record<string, unknown>)[key];
          return `${JSON.stringify(key)}:${visit(fieldValue, `${path}.${key}`)}`;
        });
      return `{${fields.join(',')}}`;
    } finally {
      active.delete(item);
    }
  };

  return visit(value, '$');
}

async function sha256Canonical(value: unknown): Promise<string> {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle || typeof TextEncoder === 'undefined') {
    throw new Error('SHA-256 Web Crypto is unavailable in this runtime.');
  }
  const canonical = canonicalizeBacktestManifestValue(value);
  const bytes = new TextEncoder().encode(canonical);
  const digest = await cryptoApi.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
}

function isCanonicalUtcTimestamp(value: string): boolean {
  if (typeof value !== 'string' || !value.endsWith('Z')) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function normalizeUniverse(input: string[], symbol: string): string[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_UNIVERSE_SYMBOLS) {
    throw new Error(`Backtest manifest marketUniverse must contain between 1 and ${MAX_UNIVERSE_SYMBOLS} symbols.`);
  }
  const normalized = input.map(value => String(value || '').trim().toUpperCase());
  if (normalized.some(value => !SYMBOL_REGEX.test(value))) {
    throw new Error('Backtest manifest marketUniverse contains an invalid stock symbol.');
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new Error('Backtest manifest marketUniverse contains duplicate symbols.');
  }
  if (!normalized.includes(symbol)) {
    throw new Error('Backtest manifest marketUniverse must include the backtested symbol.');
  }
  return normalized.sort();
}

function validateDataProvenance(provenance: BacktestDataProvenance): BacktestDataProvenance {
  if (!provenance || typeof provenance !== 'object') {
    throw new Error('Backtest manifest requires market-data provenance.');
  }
  const provider = String(provenance.provider || '').trim();
  const snapshotId = String(provenance.snapshotId || '').trim();
  if (!provider || provider.length > 128 || !snapshotId || snapshotId.length > 256) {
    throw new Error('Backtest manifest provider and snapshot ID must be non-empty bounded strings.');
  }
  if (!isCanonicalUtcTimestamp(provenance.retrievedAt) ||
      !isCanonicalUtcTimestamp(provenance.lastBarAt)) {
    throw new Error('Backtest manifest data-provenance timestamps must be canonical UTC ISO-8601 values.');
  }
  if (Date.parse(provenance.retrievedAt) < Date.parse(provenance.lastBarAt)) {
    throw new Error('Backtest manifest retrieval time cannot precede the last candle timestamp.');
  }
  if (typeof provenance.isComplete !== 'boolean' || typeof provenance.isStale !== 'boolean') {
    throw new Error('Backtest manifest provenance completeness and staleness flags must be boolean.');
  }
  if (!['RAW', 'SPLIT_ADJUSTED', 'TOTAL_RETURN'].includes(provenance.adjustmentMode)) {
    throw new Error('Backtest manifest adjustment mode is unsupported.');
  }
  return {
    provider,
    snapshotId,
    retrievedAt: provenance.retrievedAt,
    lastBarAt: provenance.lastBarAt,
    isComplete: provenance.isComplete,
    isStale: provenance.isStale,
    adjustmentMode: provenance.adjustmentMode,
  };
}

function validateCandles(candles: Candle[], expectedCount: number): void {
  if (!Array.isArray(candles) || candles.length < 1 || candles.length > MAX_MANIFEST_CANDLES) {
    throw new Error(`Backtest manifest requires between 1 and ${MAX_MANIFEST_CANDLES} candles.`);
  }
  if (candles.length !== expectedCount) {
    throw new Error('Backtest manifest candle count does not match the result candle count.');
  }
  let previousTimestamp = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < candles.length; index++) {
    const candle = candles[index];
    const values = [candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume];
    if (values.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`Backtest manifest candle ${index} contains a non-finite numeric field.`);
    }
    if (Math.abs(candle.timestamp) > 8.64e15 ||
        !Number.isFinite(new Date(candle.timestamp).getTime())) {
      throw new Error(`Backtest manifest candle ${index} timestamp is outside the supported UTC date range.`);
    }
    if (candle.timestamp <= previousTimestamp) {
      throw new Error('Backtest manifest candles must be strictly chronological without duplicate timestamps.');
    }
    if (candle.open <= 0 || candle.close <= 0 || candle.low <= 0 || candle.volume < 0 ||
        candle.high < Math.max(candle.open, candle.close, candle.low) ||
        candle.low > Math.min(candle.open, candle.close, candle.high)) {
      throw new Error(`Backtest manifest candle ${index} has invalid OHLCV values.`);
    }
    if (typeof candle.dateStr !== 'string' || !candle.dateStr.trim()) {
      throw new Error(`Backtest manifest candle ${index} has no date string.`);
    }
    previousTimestamp = candle.timestamp;
  }
}

function buildManifestDigestPayload(manifest: Omit<BacktestRunManifest, 'manifestDigest'> | BacktestRunManifest) {
  const { manifestDigest: _manifestDigest, ...payload } = manifest as BacktestRunManifest;
  return payload;
}

function validateManifestShape(manifest: BacktestRunManifest): boolean {
  if (!manifest || manifest.schemaVersion !== 1 ||
      typeof manifest.runId !== 'string' || !manifest.runId.trim() ||
      !isCanonicalUtcTimestamp(manifest.createdAt) ||
      typeof manifest.symbol !== 'string' || !SYMBOL_REGEX.test(manifest.symbol) ||
      typeof manifest.timeframe !== 'string' || !manifest.timeframe.trim() ||
      typeof manifest.requestedRange !== 'string' || !manifest.requestedRange.trim() ||
      !isCanonicalUtcTimestamp(manifest.firstCandleAt) ||
      !isCanonicalUtcTimestamp(manifest.lastCandleAt) ||
      Date.parse(manifest.lastCandleAt) < Date.parse(manifest.firstCandleAt) ||
      !Array.isArray(manifest.marketUniverse) ||
      manifest.marketUniverse.length < 1 ||
      manifest.marketUniverse.some(symbol => typeof symbol !== 'string' || !SYMBOL_REGEX.test(symbol)) ||
      !manifest.marketUniverse.includes(manifest.symbol) ||
      !manifest.dataProvenance ||
      !manifest.strategy ||
      typeof manifest.strategy.mode !== 'string' ||
      typeof manifest.strategy.version !== 'string' ||
      !manifest.simulator ||
      typeof manifest.simulator.version !== 'string' ||
      !manifest.costModel ||
      typeof manifest.costModel !== 'object' ||
      !Number.isInteger(manifest.costModel.version) ||
      manifest.costModel.version < 1 ||
      !manifest.dataQualityReasons || !Array.isArray(manifest.dataQualityReasons) ||
      typeof manifest.dataQualityEligible !== 'boolean' ||
      !Number.isInteger(manifest.candleCount) ||
      manifest.candleCount < 1) return false;

  try {
    validateDataProvenance(manifest.dataProvenance);
  } catch {
    return false;
  }

  if (!SHA256_HEX.test(manifest.strategy.strategyHash) ||
      !SHA256_HEX.test(manifest.configurationHash) ||
      !SHA256_HEX.test(manifest.costModel.costModelHash) ||
      !SHA256_HEX.test(manifest.marketUniverseHash) ||
      !SHA256_HEX.test(manifest.datasetHash) ||
      !SHA256_HEX.test(manifest.metricsHash) ||
      !SHA256_HEX.test(manifest.tradeLedgerHash) ||
      !SHA256_HEX.test(manifest.resultDigest) ||
      !SHA256_HEX.test(manifest.manifestDigest)) return false;

  return true;
}

/**
 * Creates a deterministic manifest for one completed STOCK backtest result.
 * Timestamps/run IDs identify the execution; hash fields identify the data,
 * strategy, resolved configuration, cost assumptions and calculated result.
 */
export async function createBacktestRunManifest(
  input: BacktestRunManifestInput,
): Promise<BacktestRunManifest> {
  const result = input.result;
  const runId = String(input.runId || '').trim();
  if (!runId || runId.length > 128) {
    throw new Error('Backtest manifest runId must be a non-empty string no longer than 128 characters.');
  }
  if (!isCanonicalUtcTimestamp(input.createdAt)) {
    throw new Error('Backtest manifest createdAt must be a canonical UTC ISO-8601 timestamp.');
  }
  const strategyVersion = String(input.strategyVersion || '').trim();
  const simulatorVersion = String(input.simulatorVersion || '').trim();
  if (!strategyVersion || strategyVersion.length > 128 ||
      !simulatorVersion || simulatorVersion.length > 128) {
    throw new Error('Backtest manifest strategy and simulator versions must be non-empty bounded strings.');
  }
  const symbol = String(result.symbol || '').trim().toUpperCase();
  if (!SYMBOL_REGEX.test(symbol)) {
    throw new Error('Backtest manifest requires a valid STOCK symbol.');
  }
  if (!Number.isInteger(result.candleCount) || result.candleCount < 1) {
    throw new Error('Backtest manifest result candleCount must be a positive integer.');
  }
  validateCandles(result.candles, result.candleCount);
  if (!Array.isArray(result.trades) || result.trades.length > MAX_MANIFEST_TRADES) {
    throw new Error(`Backtest manifest trade ledger must contain no more than ${MAX_MANIFEST_TRADES} rows.`);
  }
  if (String(result.config.symbol || '').trim().toUpperCase() !== symbol ||
      result.config.timeframe !== result.timeframe) {
    throw new Error('Backtest manifest result identity does not match the strategy configuration identity.');
  }

  const dataProvenance = validateDataProvenance(input.dataProvenance);
  const marketUniverse = normalizeUniverse(input.marketUniverse, symbol);
  const lastCandleAt = new Date(result.candles[result.candles.length - 1].timestamp).toISOString();
  if (dataProvenance.lastBarAt !== lastCandleAt) {
    throw new Error('Backtest manifest data-provenance lastBarAt must match the final candle timestamp exactly.');
  }
  const mode = result.config.strategyMode || 'trullas_divergence';
  if (!['trullas_divergence', 'ttm_squeeze_stack', 'stacked_ema_pullback'].includes(mode)) {
    throw new Error('Backtest manifest strategy mode is unsupported.');
  }
  const costModel = result.config.costModel as BacktestCostModel | undefined;
  if (!costModel || !Number.isInteger(costModel.version) || costModel.version < 1 ||
      ![costModel.entryCostBps, costModel.exitCostBps,
        costModel.commissionPerShare, costModel.minimumCommissionPerOrder]
        .every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
    throw new Error('Backtest manifest requires a resolved, finite, versioned cost model in the backtest configuration.');
  }

  const strategyDefinition = {
    mode,
    version: strategyVersion,
    targetMode: result.config.targetMode,
    minQualityScore: result.config.minQualityScore,
    rsiFilter: result.config.rsiFilter ?? null,
  };
  const datasetHash = await sha256Canonical(result.candles);
  const strategyHash = await sha256Canonical(strategyDefinition);
  const configurationHash = await sha256Canonical(result.config);
  const costModelHash = await sha256Canonical(costModel);
  const marketUniverseHash = await sha256Canonical(marketUniverse);
  const metricsHash = await sha256Canonical(result.metrics);
  const tradeLedgerHash = await sha256Canonical(result.trades);
  const dataProvenanceHash = await sha256Canonical(dataProvenance);

  const resultDigest = await sha256Canonical({
    datasetHash,
    strategyHash,
    configurationHash,
    costModelHash,
    marketUniverseHash,
    metricsHash,
    tradeLedgerHash,
    dataProvenanceHash,
    grossTotalPnl: result.grossTotalPnl,
    totalFeeDragDollars: result.totalFeeDragDollars,
    ruleAttribution: result.ruleAttribution,
  });
  const dataQualityReasons: string[] = [];
  if (!dataProvenance.isComplete) dataQualityReasons.push('MARKET_DATA_HISTORY_INCOMPLETE');
  if (dataProvenance.isStale) dataQualityReasons.push('MARKET_DATA_SNAPSHOT_STALE');

  const manifestWithoutDigest: Omit<BacktestRunManifest, 'manifestDigest'> = {
    schemaVersion: 1,
    runId,
    createdAt: input.createdAt,
    symbol,
    timeframe: result.timeframe,
    requestedRange: result.range,
    candleCount: result.candleCount,
    firstCandleAt: new Date(result.candles[0].timestamp).toISOString(),
    lastCandleAt: new Date(result.candles[result.candles.length - 1].timestamp).toISOString(),
    marketUniverse,
    dataProvenance,
    // Delayed/stale market snapshots are acceptable for controlled Paper
    // strategy validation. Preserve the warning in provenance, but only
    // incomplete history blocks promotion eligibility; execution-quality
    // claims remain separately constrained by the feed's latency.
    dataQualityEligible: dataProvenance.isComplete,
    dataQualityReasons,
    strategy: {
      mode,
      version: strategyVersion,
      strategyHash,
    },
    simulator: {
      version: simulatorVersion,
    },
    configurationHash,
    costModel: {
      version: costModel.version,
      costModelHash,
    },
    marketUniverseHash,
    datasetHash,
    metricsHash,
    tradeLedgerHash,
    resultDigest,
  };
  const manifestDigest = await sha256Canonical(manifestWithoutDigest);
  return { ...manifestWithoutDigest, manifestDigest };
}

/**
 * Verifies the immutable manifest envelope. It cannot verify the original data
 * or ledger unless those source artifacts are independently supplied and hashed.
 */
export async function verifyBacktestRunManifest(
  manifest: BacktestRunManifest,
): Promise<BacktestManifestVerification> {
  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, reason: 'MALFORMED_MANIFEST' };
  }
  if (manifest.schemaVersion !== 1) {
    return { valid: false, reason: 'UNSUPPORTED_SCHEMA' };
  }
  try {
    if (!validateManifestShape(manifest)) {
      return { valid: false, reason: 'INVALID_HASH_FORMAT' };
    }
    const expectedDigest = await sha256Canonical(buildManifestDigestPayload(manifest));
    if (expectedDigest !== manifest.manifestDigest) {
      return { valid: false, reason: 'DIGEST_MISMATCH' };
    }
    return { valid: true, reason: 'VALID' };
  } catch (error) {
    if (error instanceof Error && error.message.includes('Web Crypto is unavailable')) {
      return { valid: false, reason: 'CRYPTO_UNAVAILABLE' };
    }
    return { valid: false, reason: 'MALFORMED_MANIFEST' };
  }
}
